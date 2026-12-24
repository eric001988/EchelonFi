#!/usr/bin/env bash
set -euo pipefail

# 10 秒真网协议连通性 + 24 协程令牌桶并发排队烟测
# 直接复用 backend/pkg/{netpool,hlsdk,marketcandles}，阻断 HTTP/2 帧失配与短超时误杀回归。

ROOT_DIR="$(cd "$(dirname "${BASH_SOURCE[0]}")/.." && pwd)"
cd "${ROOT_DIR}/backend"
go run ./cmd/smoke-net
