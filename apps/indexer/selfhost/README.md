# Self-hosted Swaylend indexer

Runs the mainnet USDC indexer on our own box instead of Envio's hosted
service ($70/mo). Three containers: Postgres, Hasura, and the indexer.

## Why it looks like this

The host it was built for is a shared 2 vCPU / 3.8 GB VM that already
runs an unrelated application. Two consequences shape this setup:

- **Every service is memory-capped.** A 66M-block backfill will happily
  eat all available RAM; without caps the other tenant gets OOM-killed.
  The host also needs swap (`/swapfile`, 4 GB) and `vm.swappiness=10`.
- **The indexer runs in a Node 20 container.** The host is on Node 18,
  which the monorepo root rejects (`engines: >=20.18.0`), and upgrading
  the host Node would disturb the other tenant.

Postgres and Hasura bind to **127.0.0.1 only**. Nothing is exposed
directly; public access is terminated by a reverse proxy in front of
Hasura. The dev compose that `envio codegen` generates is not safe to
expose — it ships `POSTGRES_PASSWORD: testing`, an admin secret of
`testing`, the console enabled, and ports on all interfaces.

## Setup

```sh
git clone https://github.com/Swaylend/swaylend-monorepo.git /opt/swaylend/swaylend-monorepo
cd /opt/swaylend/swaylend-monorepo/apps/indexer/selfhost
cp .env.example .env
# fill in ENVIO_PG_PASSWORD and HASURA_GRAPHQL_ADMIN_SECRET
docker compose up -d
```

First boot installs dependencies and runs codegen inside the container,
so it takes a few minutes before indexing starts.

## Operating

```sh
docker compose logs -f indexer     # progress
docker compose ps                  # health
docker stats --no-stream           # memory headroom
```

Backfill starts at block 3,000,000 (`config.mainnet.usdc.yaml`).

GraphQL is at `http://127.0.0.1:8080/v1/graphql`. Point the frontend at
the public URL via `NEXT_PUBLIC_ENVIO_GRAPHQL_URL`.

## Resetting

```sh
docker compose down
docker volume rm selfhost_db_data   # wipes indexed data; full resync
docker compose up -d
```
