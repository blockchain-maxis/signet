# Built from the repo root: docker build -f apps/verifier/Dockerfile .
# No container engine and no socket in the image: mounting the host's docker.sock would give the
# verifier root on the host. The operator chooses how builds get an engine.
FROM node:22-slim
RUN apt-get update && apt-get install -y --no-install-recommends tini && rm -rf /var/lib/apt/lists/*
RUN corepack enable
WORKDIR /app
COPY pnpm-lock.yaml pnpm-workspace.yaml package.json tsconfig.base.json ./
COPY apps/verifier/package.json apps/verifier/
RUN pnpm install --frozen-lockfile --filter @signet/verifier...
COPY apps/verifier apps/verifier
USER node
ENTRYPOINT ["tini", "--"]
CMD ["pnpm", "--filter", "@signet/verifier", "exec", "tsx", "src/index.ts"]
