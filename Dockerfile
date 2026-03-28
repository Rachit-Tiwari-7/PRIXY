# Stage 1: Build & Compile (Builder)
FROM node:20-slim AS builder

# Install only necessary tools for the build phase
RUN apt-get update && apt-get install -y git python3 curl && \
    rm -rf /var/lib/apt/lists/*

WORKDIR /app

# Download pre-built tree-sitter WASM parsers with validation
RUN mkdir -p parsers && \
    BASE_URL="https://github.com/PR-AUTOMATE/tree-sitter-wasm/raw/main" && \
    echo "Downloading tree-sitter parsers..." && \
    for lang in javascript typescript python go cpp rust java c tsx; do \
        echo "Downloading tree-sitter-$lang.wasm..." && \
        curl -fsSL "$BASE_URL/tree-sitter-$lang.wasm" -o "parsers/tree-sitter-$lang.wasm" 2>/dev/null && \
        ls -la "parsers/tree-sitter-$lang.wasm" || \
        echo "WARNING: Failed to download tree-sitter-$lang.wasm - some language parsing may be unavailable"; \
    done && \
    echo "Parser download complete" && \
    ls -la parsers/

# Copy dependency manifests
COPY package*.json ./

# Install all dependencies (Native compilers removed to speed up build)
ENV npm_config_loglevel=notice
RUN npm ci --ignore-scripts && npm cache clean --force

# Copy project source
COPY . .

# Compile TypeScript to JavaScript
RUN npm run build

# Remove development dependencies to reduce image size
RUN npm prune --production && npm cache clean --force

# Stage 2: Production Runtime (Final)
FROM node:20-slim

# Install only necessary runtime tools: Git and Python
RUN apt-get update && apt-get install -y git python3 && \
    rm -rf /var/lib/apt/lists/*

WORKDIR /app

# Copy parsers, node_modules, and lib from the builder stage
COPY --from=builder /app/parsers ./parsers
COPY --from=builder /app/node_modules ./node_modules
COPY --from=builder /app/lib ./lib
COPY --from=builder /app/package*.json ./

# Copy optional architectural rules files
COPY --from=builder /app/*.md ./

# Hugging Face forwards to port 7860
EXPOSE 7860
ENV PORT=7860
ENV HOST=0.0.0.0
ENV PARSER_DIR=/app/parsers
ENV LOG_LEVEL=debug

# Pre-start validation
HEALTHCHECK --interval=30s --timeout=10s --start-period=40s --retries=3 \
    CMD node -e "require('./lib/index.js'); console.log('Health check passed')" || exit 1

# Start the PRIX service using the compiled output
CMD ["npm", "start"]
