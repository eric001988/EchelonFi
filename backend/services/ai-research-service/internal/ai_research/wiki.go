package ai_research

import (
	"errors"
	"fmt"
	"os"
	"path/filepath"
	"regexp"
	"strings"
)

var (
	// ErrInvalidWikiPath 表示目标 Wiki 路径存在遍历风险或文件名非法。
	ErrInvalidWikiPath = errors.New("invalid llm-wiki path")

	safeRoundCodeRe = regexp.MustCompile(`^[A-Za-z0-9][A-Za-z0-9_-]{0,95}$`)
)

// WriteWikiRoundSummary 将研究轮次摘要以防路径遍历校验 + 临时文件原子 rename 的方式写入
// <wikiRoot>/experiments/<roundCode>.md。返回写入后的规范相对路径。
func WriteWikiRoundSummary(wikiRoot, roundCode, content string) (relPath string, retErr error) {
	trimmedCode := strings.TrimSpace(roundCode)
	if !safeRoundCodeRe.MatchString(trimmedCode) {
		return "", fmt.Errorf("%w: unsafe round code %q", ErrInvalidWikiPath, roundCode)
	}
	if strings.Contains(trimmedCode, "..") || strings.ContainsAny(trimmedCode, `/\`) {
		return "", fmt.Errorf("%w: path traversal detected in %q", ErrInvalidWikiPath, roundCode)
	}

	rootClean := filepath.Clean(strings.TrimSpace(wikiRoot))
	if rootClean == "" || rootClean == "." || rootClean == string(filepath.Separator) {
		return "", fmt.Errorf("%w: invalid wiki root %q", ErrInvalidWikiPath, wikiRoot)
	}
	absRoot, err := filepath.Abs(rootClean)
	if err != nil {
		return "", fmt.Errorf("resolve wiki root: %w", err)
	}

	expDir := filepath.Join(absRoot, "experiments")
	if mkdirErr := os.MkdirAll(expDir, 0o750); mkdirErr != nil {
		return "", fmt.Errorf("create wiki experiments dir: %w", mkdirErr)
	}

	// 通过 EvalSymlinks 解析实际根目录与实验目录，阻止符号链接逃逸。
	realRoot, err := filepath.EvalSymlinks(absRoot)
	if err != nil {
		return "", fmt.Errorf("eval wiki root symlinks: %w", err)
	}
	realExpDir, err := filepath.EvalSymlinks(expDir)
	if err != nil {
		return "", fmt.Errorf("eval wiki experiments dir symlinks: %w", err)
	}
	if relDir, relErr := filepath.Rel(realRoot, realExpDir); relErr != nil || relDir == ".." || strings.HasPrefix(relDir, ".."+string(filepath.Separator)) {
		return "", fmt.Errorf("%w: experiments directory escapes wiki root", ErrInvalidWikiPath)
	}

	targetPath := filepath.Join(realExpDir, trimmedCode+".md")
	relTarget, err := filepath.Rel(realExpDir, targetPath)
	if err != nil || relTarget == ".." || strings.HasPrefix(relTarget, ".."+string(filepath.Separator)) || strings.ContainsRune(relTarget, filepath.Separator) {
		return "", fmt.Errorf("%w: target escapes experiments directory", ErrInvalidWikiPath)
	}

	// 若目标已存在且是符号链接，拒绝写入防止跟随符号链接覆盖任意文件。
	if info, lstatErr := os.Lstat(targetPath); lstatErr == nil && info.Mode()&os.ModeSymlink != 0 {
		return "", fmt.Errorf("%w: target path is a symlink", ErrInvalidWikiPath)
	}

	tmpFile, err := os.CreateTemp(realExpDir, ".wiki-"+trimmedCode+"-*.tmp")
	if err != nil {
		return "", fmt.Errorf("create wiki temp file: %w", err)
	}
	tmpPath := tmpFile.Name()
	cleanupTmp := true
	defer func() {
		if cleanupTmp {
			if rmErr := os.Remove(tmpPath); rmErr != nil && !errors.Is(rmErr, os.ErrNotExist) {
				retErr = errors.Join(retErr, fmt.Errorf("remove wiki temp file: %w", rmErr))
			}
		}
	}()

	if _, err = tmpFile.WriteString(content); err != nil {
		return "", errors.Join(fmt.Errorf("write wiki temp file: %w", err), closeWikiTmp(tmpFile))
	}
	if err = tmpFile.Sync(); err != nil {
		return "", errors.Join(fmt.Errorf("sync wiki temp file: %w", err), closeWikiTmp(tmpFile))
	}
	if err = tmpFile.Chmod(0o600); err != nil {
		return "", errors.Join(fmt.Errorf("chmod wiki temp file: %w", err), closeWikiTmp(tmpFile))
	}
	if err = tmpFile.Close(); err != nil {
		return "", fmt.Errorf("close wiki temp file: %w", err)
	}
	if err = os.Rename(tmpPath, targetPath); err != nil {
		return "", fmt.Errorf("atomic rename wiki file: %w", err)
	}
	cleanupTmp = false

	return filepath.ToSlash(filepath.Join(rootClean, "experiments", trimmedCode+".md")), nil
}

func closeWikiTmp(f *os.File) error {
	if err := f.Close(); err != nil {
		return fmt.Errorf("close wiki temp file: %w", err)
	}
	return nil
}
