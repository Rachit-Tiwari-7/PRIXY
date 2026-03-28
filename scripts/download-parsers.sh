#!/bin/bash
mkdir -p parsers
BASE_URL="https://github.com/PR-AUTOMATE/tree-sitter-wasm/raw/main"

languages=("javascript" "typescript" "python" "go" "cpp" "rust" "java" "c" "tsx")

for lang in "${languages[@]}"; do
  echo "Downloading $lang.wasm..."
  curl -L "$BASE_URL/tree-sitter-$lang.wasm" -o "parsers/tree-sitter-$lang.wasm" || echo "Failed to download $lang"
done
