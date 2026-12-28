.PHONY: setup up down migrate seed run test test-e2e chaos bench lint typecheck

setup:      ## install deps, start infra, migrate, seed
	pnpm install
	pnpm run up
	sleep 5
	pnpm migrate
	pnpm seed

up:
	pnpm run up

down:
	pnpm run down

migrate:
	pnpm migrate

seed:
	pnpm seed

run:
	pnpm dev

test:
	pnpm test

test-e2e:
	pnpm test:e2e

chaos:
	pnpm chaos

bench:
	pnpm bench

lint:
	pnpm lint

typecheck:
	pnpm typecheck
