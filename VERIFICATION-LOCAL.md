# FlowForge local verification

187 tests passed across 18 files with PostgreSQL 16. A browser check opened the seeded leave template and inspected a manager step. Node 20.18.1 needed NODE_OPTIONS=--experimental-require-module for a transitive ESM dependency. Use a recent Node 22 release. The full browser approval journey was not tested.

Database tests alone cannot guarantee exactly-once effects at an external provider.

## Reproduce the main check

Run from the repository root after setup.

~~~sh
pnpm install --frozen-lockfile
pnpm test
~~~

Other benchmark tables describe separate experiments or planned measurements.
