package pg

import (
	"context"
	"crypto/rand"
	"encoding/hex"
	"errors"
	"os"
	"strings"
	"testing"
	"time"

	"echelonfi/internal/model/internal/sqlcdb"
)

func openTestStore(t *testing.T) *Store {
	t.Helper()
	ctx, cancel := context.WithTimeout(context.Background(), 5*time.Second)
	defer cancel()

	cfg := LoadConfigFromEnv()
	if testDSN := strings.TrimSpace(os.Getenv("PG_TEST_DSN")); testDSN != "" {
		cfg.DSN = testDSN
	}
	store, err := Open(ctx, cfg)
	if err != nil {
		t.Skipf("postgres unavailable at %s: %v", cfg.DSN, err)
	}
	t.Cleanup(store.Close)
	return store
}

func randomHexSuffix(t *testing.T) string {
	t.Helper()
	buf := make([]byte, 8)
	if _, err := rand.Read(buf); err != nil {
		t.Fatalf("rand.Read failed: %v", err)
	}
	return hex.EncodeToString(buf)
}

func TestStoreCommitRollbackAndNestedSavepoint(t *testing.T) {
	store := openTestStore(t)
	ctx := context.Background()
	suffix := randomHexSuffix(t)

	addrCommit := "0xcommit" + suffix
	addrRollback := "0xrb" + suffix
	addrNestedKeep := "0xkeep" + suffix
	addrNestedRB := "0xsubrb" + suffix

	defer func() {
		for _, addr := range []string{addrCommit, addrRollback, addrNestedKeep, addrNestedRB} {
			_, _ = store.pool.Exec(ctx, "DELETE FROM vault.users WHERE login_address = $1", addr)
		}
	}()

	// 1. 顶层事务提交应持久化。
	if err := store.RunInTx(ctx, func(txCtx context.Context) error {
		_, err := store.Queries(txCtx).CreateUser(txCtx, sqlcdb.CreateUserParams{
			Lower: addrCommit,
			Role:  "user",
		})
		return err
	}); err != nil {
		t.Fatalf("commit tx failed: %v", err)
	}
	got, err := store.Queries(ctx).GetUserByLoginAddress(ctx, addrCommit)
	if err != nil {
		t.Fatalf("expected committed user, got error: %v", err)
	}
	if got.LoginAddress != addrCommit {
		t.Fatalf("login_address = %q, want %q", got.LoginAddress, addrCommit)
	}

	// 2. 顶层事务返回错误应全量回滚。
	sentinel := errors.New("force rollback")
	err = store.RunInTx(ctx, func(txCtx context.Context) error {
		if _, createErr := store.Queries(txCtx).CreateUser(txCtx, sqlcdb.CreateUserParams{
			Lower: addrRollback,
			Role:  "user",
		}); createErr != nil {
			return createErr
		}
		return sentinel
	})
	if !errors.Is(err, sentinel) {
		t.Fatalf("rollback tx err = %v, want %v", err, sentinel)
	}
	if _, err = store.Queries(ctx).GetUserByLoginAddress(ctx, addrRollback); !IsNotFound(err) {
		t.Fatalf("expected IsNotFound for rolled-back user, got: %v", err)
	}

	// 3. 嵌套 SAVEPOINT 回滚不应影响外层事务提交。
	if err = store.RunInTx(ctx, func(txCtx context.Context) error {
		if _, createErr := store.Queries(txCtx).CreateUser(txCtx, sqlcdb.CreateUserParams{
			Lower: addrNestedKeep,
			Role:  "user",
		}); createErr != nil {
			return createErr
		}
		subErr := store.RunInTx(txCtx, func(subCtx context.Context) error {
			if _, innerErr := store.Queries(subCtx).CreateUser(subCtx, sqlcdb.CreateUserParams{
				Lower: addrNestedRB,
				Role:  "user",
			}); innerErr != nil {
				return innerErr
			}
			return errors.New("rollback savepoint only")
		})
		if subErr == nil {
			t.Fatalf("expected sub-tx error")
		}
		return nil
	}); err != nil {
		t.Fatalf("outer tx failed: %v", err)
	}

	if _, err = store.Queries(ctx).GetUserByLoginAddress(ctx, addrNestedKeep); err != nil {
		t.Fatalf("expected outer user committed, got: %v", err)
	}
	if _, err = store.Queries(ctx).GetUserByLoginAddress(ctx, addrNestedRB); !IsNotFound(err) {
		t.Fatalf("expected savepoint user rolled back, got: %v", err)
	}

	// 4. 连接池统计与错误分类辅助函数。
	if st := store.Stats(); st.MaxConns <= 0 {
		t.Fatalf("invalid pool max conns: %+v", st)
	}
	if err = store.Ping(ctx); err != nil {
		t.Fatalf("Ping failed: %v", err)
	}
}
