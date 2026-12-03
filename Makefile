CCLSP_HOME := $(dir $(abspath $(lastword $(MAKEFILE_LIST))))
BUN := $(CCLSP_HOME)node_modules/.bin/bun
HOST ?= 127.0.0.1
PORT ?= 7890
CCLSP_CONFIG_PATH ?= $(CCLSP_HOME)cclsp.json
MCP_URL ?= http://$(HOST):$(PORT)/mcp

.PHONY: help setup check test dev-http serve-http status

help:
	@echo "cclsp development"
	@echo ""
	@echo "  make setup       Install the pinned local Bun and dependencies"
	@echo "  make check       Format/lint, typecheck, and run the complete unit suite"
	@echo "  make dev-http    Run restart-on-save HTTP MCP at $(MCP_URL)"
	@echo "  make serve-http  Build and run the production HTTP MCP"
	@echo "  make status      Probe the persistent server without changing it"

setup:
	npm ci

check:
	npm exec -- biome check .
	npm run typecheck
	npm test

test:
	npm test

dev-http:
	@test -x "$(BUN)" || { echo "Run make setup first" >&2; exit 1; }
	CCLSP_CONFIG_PATH="$(CCLSP_CONFIG_PATH)" CCLSP_BUN="$(BUN)" \
		node scripts/dev-http-supervisor.mjs serve-http --host "$(HOST)" --port "$(PORT)"

serve-http:
	@test -x "$(BUN)" || { echo "Run make setup first" >&2; exit 1; }
	CCLSP_CONFIG_PATH="$(CCLSP_CONFIG_PATH)" npm run build
	CCLSP_CONFIG_PATH="$(CCLSP_CONFIG_PATH)" node dist/index.js serve-http --host "$(HOST)" --port "$(PORT)"

status:
	@curl -fsS --max-time 1 "$(patsubst %/mcp,%/healthz,$(MCP_URL))" \
	  || { echo "cclsp unavailable at $(MCP_URL)" >&2; exit 1; }
	@echo
