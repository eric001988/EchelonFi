-- +goose Up
-- 0.0.2 全新底座初始化：扩展、8 个 Schema 与最小权限角色（严格幂等，零业务版本号）
SET LOCAL lock_timeout = '2s';

CREATE EXTENSION IF NOT EXISTS pgcrypto;

CREATE SCHEMA IF NOT EXISTS vault;
CREATE SCHEMA IF NOT EXISTS engine;
CREATE SCHEMA IF NOT EXISTS collector;
CREATE SCHEMA IF NOT EXISTS decision;
CREATE SCHEMA IF NOT EXISTS radar;
CREATE SCHEMA IF NOT EXISTS backtest;
CREATE SCHEMA IF NOT EXISTS research;
CREATE SCHEMA IF NOT EXISTS ops;

-- +goose StatementBegin
DO $$
BEGIN
    IF NOT EXISTS (SELECT 1 FROM pg_roles WHERE rolname = 'echelon_copy_agent_ro') THEN
        CREATE ROLE echelon_copy_agent_ro NOINHERIT NOLOGIN;
    END IF;
    IF NOT EXISTS (SELECT 1 FROM pg_roles WHERE rolname = 'echelon_vault_rw') THEN
        CREATE ROLE echelon_vault_rw NOINHERIT NOLOGIN;
    END IF;
    IF NOT EXISTS (SELECT 1 FROM pg_roles WHERE rolname = 'echelon_exec') THEN
        CREATE ROLE echelon_exec NOINHERIT NOLOGIN;
    END IF;
    IF NOT EXISTS (SELECT 1 FROM pg_roles WHERE rolname = 'echelon_core') THEN
        CREATE ROLE echelon_core NOINHERIT NOLOGIN;
    END IF;
    IF NOT EXISTS (SELECT 1 FROM pg_roles WHERE rolname = 'echelon_research') THEN
        CREATE ROLE echelon_research NOINHERIT NOLOGIN;
    END IF;
END $$;
-- +goose StatementEnd

-- +goose Down
-- 开发回滚保护：生产禁止自动执行 Down。
DROP SCHEMA IF EXISTS ops;
DROP SCHEMA IF EXISTS research;
DROP SCHEMA IF EXISTS backtest;
DROP SCHEMA IF EXISTS radar;
DROP SCHEMA IF EXISTS decision;
DROP SCHEMA IF EXISTS collector;
DROP SCHEMA IF EXISTS engine;
DROP SCHEMA IF EXISTS vault;
