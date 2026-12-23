#!/usr/bin/env bash
set -euo pipefail

cd "$(dirname "$0")"

# 当前工作分支不一定是 main；本地 main 也可能只是旧镜像。
# 同步和推送都以当前分支的 upstream 为准，不能写死 main。
branch="$(git symbolic-ref --quiet --short HEAD)" || {
  echo "错误：当前处于 detached HEAD，请先切换到带 upstream 的分支。" >&2
  exit 1
}
upstream="$(git rev-parse --abbrev-ref --symbolic-full-name '@{u}' 2>/dev/null)" || {
  echo "错误：当前分支 ${branch} 没有设置 upstream，无法确定同步和推送目标。" >&2
  exit 1
}
if [[ "$upstream" != */* ]]; then
  echo "错误：无法从 upstream「${upstream}」解析远端分支。" >&2
  exit 1
fi
remote="${upstream%%/*}"
remote_branch="${upstream#*/}"

# 先同步远程，避免 non-fast-forward 导致 push 失败。
# 构建检查放在 pull 之后，校验的才是这次真正要上线的内容。
echo "==> 同步远程（${branch} → ${upstream}）"
git pull --rebase --autostash

# 第 1 步会把明文铺到 content/post/<slug>/index.md，第 4 步才裁回 stub。
# 中间任何中断（Ctrl-C、hugo 报错）都不能让明文留在可提交路径里。
#
# 第 2 步渲染到独立临时目录，不写 public/：hugo server 默认也会把页面落盘到
# public/，一旦在加密中途重建（它不带 HUGO_ENCRYPT_PLAIN），第 3 步就会读到
# 锁定态页面并报 “未找到 <div class="article-content">”。ENCRYPT_PLAIN_DIR
# 让 encrypt.mjs 去临时目录取明文。
PLAIN_OUT="$(mktemp -d "${TMPDIR:-/tmp}/blog-encrypt-plain.XXXXXX")"
export ENCRYPT_PLAIN_DIR="$PLAIN_OUT"

cleanup_plaintext() {
  node scripts/encrypt.mjs --stubify-all >/dev/null 2>&1 || true
  rm -rf "$PLAIN_OUT"
}
on_interrupt() {
  echo "→ 中断：把 content/post 下的加密文章裁回 stub，避免明文入库" >&2
  exit 130  # the EXIT trap above does the cleanup exactly once
}
trap cleanup_plaintext EXIT
trap on_interrupt INT TERM

# 1. content/private/ 明文源 → content/post/（临时完整版，供 hugo 渲染）
node scripts/encrypt.mjs --prepare

# 2. 渲染明文站点到临时目录（不碰 public/，避免和 dev server 抢同一个目录）
HUGO_ENCRYPT_PLAIN=1 hugo --quiet --buildFuture --cleanDestinationDir --destination "$PLAIN_OUT"

# 3. 加密有变更的文章（交互输入密码；多篇同密码可预设 ENCRYPT_PASSWORD）
LIST=$(node scripts/encrypt.mjs --list)
if [ -n "$LIST" ]; then
  echo "→ 发现需要（重新）加密的文章："
  while IFS= read -r line; do
    [ -z "$line" ] && continue
    slug=${line%%$'\t'*}
    title=${line#*$'\t'}
    if [ -n "${ENCRYPT_PASSWORD:-}" ]; then
      pwd="$ENCRYPT_PASSWORD"
    else
      read -s -p "  「${title}」的密码: " pwd < /dev/tty
      echo
    fi
    ENCRYPT_PASSWORD="$pwd" node scripts/encrypt.mjs --slug "$slug"
    unset pwd
  done <<< "$LIST"
fi

# 4. 兜底：确保 content 下加密文章都是 stub（无明文残留）
node scripts/encrypt.mjs --stubify-all

# 5. 与 CI 相同的构建参数，先在本地发现内容错误（校验 stub 态，即真正上线的版本）。
if command -v hugo >/dev/null 2>&1; then
  echo "==> 本地构建检查"

  # 本地与 CI 的 Hugo 版本不一致时只告警：不阻断，但要说清构建结果可能有差异。
  ci_hugo=$(awk -F'"' '/HUGO_VERSION:/ {print $2; exit}' .github/workflows/deploy.yml 2>/dev/null || true)
  local_hugo=$(hugo version 2>/dev/null | sed -n 's/^hugo v\([0-9][0-9.]*\).*/\1/p')
  if [[ -n "$ci_hugo" && -n "$local_hugo" && "$ci_hugo" != "$local_hugo" ]]; then
    echo "警告：本地 Hugo $local_hugo 与 CI 的 $ci_hugo 不一致，构建结果可能有差异" >&2
  fi

  hugo --minify --buildFuture --cleanDestinationDir --gc >/dev/null

  # 本地也生成搜索索引，否则 public/ 里的搜索永远不可用（static/pagefind 已 gitignore）
  if [ -x scripts/pagefind.sh ]; then
    ./scripts/pagefind.sh >/dev/null 2>&1 || echo "警告：Pagefind 索引生成失败，本地搜索不可用" >&2
  fi

  # 链接检查只读 public/，放在 Pagefind 前面也能拦住标签/资源 404。
  node scripts/check-links.mjs
else
  echo "警告：未找到 hugo，跳过本地构建检查" >&2
fi

# 6. 发版前硬校验：任何 encrypted 页面都不能是明文，也不能残留未加密配图。
node scripts/encrypt.mjs --verify-stubs

# 7. 提交源码 + 加密数据（public 在 .gitignore，不会提交）
git add -A
if git diff --cached --quiet; then
  ahead="$(git rev-list --count '@{u}..HEAD')"
  if [[ "$ahead" -eq 0 ]]; then
    echo "没有改动需要提交，本地与 ${upstream} 已同步。"
    exit 0
  fi
  echo "没有新改动需要提交；检测到 ${ahead} 个本地提交未推送，继续推送。"
else
  git commit -m "update $(date '+%Y-%m-%d %H:%M:%S')"
fi

echo "==> 推送（HEAD → ${upstream}）"
git push "$remote" "HEAD:${remote_branch}"

# 可选：等待并检查 GitHub Actions 部署结果，避免“push 成功但部署失败”。
if command -v gh >/dev/null 2>&1 && gh auth status >/dev/null 2>&1; then
  echo "==> 等待 GitHub Actions 部署"
  head_sha=$(git rev-parse HEAD)
  run_id=""
  for _ in {1..15}; do
    run_id=$(gh run list --workflow=deploy.yml --branch="$remote_branch" --limit=20 \
      --json databaseId,headSha \
      --jq ".[] | select(.headSha == \"$head_sha\") | .databaseId" | head -n1 || true)
    [[ -n "$run_id" ]] && break
    sleep 2
  done

  if [[ -n "$run_id" ]]; then
    gh run watch "$run_id" --exit-status
  else
    echo "未找到本次提交对应的部署运行，请手动检查：gh run list" >&2
    exit 1
  fi
else
  echo "提示：未安装或未登录 gh，跳过部署结果检查。"
  echo "查看部署状态：gh run list --workflow=deploy.yml"
fi
