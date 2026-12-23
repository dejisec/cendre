SHELL := /bin/bash

.PHONY: help install run verify test_worker test_frontend test_e2e deploy

E2E_URL ?= http://127.0.0.1:8787

help:
	@echo "Cendre – common workflows"
	@echo
	@echo "  make install        # install dependencies"
	@echo "  make run            # build and serve everything at http://127.0.0.1:8787"
	@echo "  make verify         # types, lint, all unit tests and the build"
	@echo "  make test_worker    # API and storage tests, in the Workers runtime"
	@echo "  make test_frontend  # component and crypto tests"
	@echo "  make test_e2e       # browser tests against E2E_URL (needs 'make run')"
	@echo "  make deploy         # verify, then deploy to Cloudflare"

install:
	npm ci
	npm ci --prefix frontend

run:
	npm run dev

verify:
	npm run verify

test_worker:
	npm run test:worker

test_frontend:
	npm run test:frontend

test_e2e:
	CENDRE_E2E_BASE_URL=$(E2E_URL) npm run e2e

deploy:
	npm run deploy
