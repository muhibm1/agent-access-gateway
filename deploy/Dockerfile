# Agent Access Gateway: one image, two entry points.
#
#   gateway   node /app/dist/main.js            (the default command)
#   approver  node /app/dist/approver/main.js   (the approval web page)
#
# Build from the repository root:
#   docker build -f deploy/Dockerfile -t agent-access-gateway:dev .
#
# A third target, mock-servicenow, builds the stand-in for ServiceNow used by the local compose stack and
# the kind cluster. It contains test code and is never shipped:
#   docker build -f deploy/Dockerfile --target mock-servicenow -t aag-mock-servicenow:dev .
#
# The base is pinned by digest (node 22.23.0, Debian bookworm slim). To move it, pull the new tag, read its
# digest with `docker images --digests`, and change NODE_IMAGE. mirror.gcr.io is a public copy of Docker Hub
# with the same digests; it is used because Docker Hub limits anonymous pulls. Pass
# --build-arg NODE_IMAGE=node:22.23.0-bookworm-slim@sha256:<same digest> to pull from Docker Hub instead.
#
# No secret is ever copied into the image. The audit key, the token encryption key and the client secrets
# are mounted as files at run time (see docs/runbook.md).
ARG NODE_IMAGE=mirror.gcr.io/library/node:22.23.0-bookworm-slim@sha256:d9f850096136edbc402debdd8729579a288aac64574ada0ff4db26b6ae58b0b2

# ---- build: install every dependency from the lock file, compile TypeScript -------------------------
FROM ${NODE_IMAGE} AS build
WORKDIR /src
# Optional extra certificate authority for networks that inspect TLS (a corporate proxy). Put a file named
# ca.crt in deploy/build-ca/ to use it. It is used only while npm downloads, and never reaches the final image.
COPY deploy/build-ca/ /tmp/build-ca/
COPY package.json package-lock.json ./
RUN if [ -f /tmp/build-ca/ca.crt ]; then export NODE_EXTRA_CA_CERTS=/tmp/build-ca/ca.crt; fi; \
    npm ci --no-audit --no-fund
COPY tsconfig.json ./
COPY src ./src
COPY rulebook ./rulebook
RUN npx tsc -p tsconfig.json

# ---- prod-deps: only the runtime dependencies, plus the list of what is installed ---------------------
FROM ${NODE_IMAGE} AS prod-deps
WORKDIR /app
COPY deploy/build-ca/ /tmp/build-ca/
COPY package.json package-lock.json ./
RUN if [ -f /tmp/build-ca/ca.crt ]; then export NODE_EXTRA_CA_CERTS=/tmp/build-ca/ca.crt; fi; \
    npm ci --omit=dev --no-audit --no-fund --ignore-scripts \
    && mkdir -p /app/sbom \
    && npm ls --all --omit=dev --json > /app/sbom/npm-ls.json \
    && node -e 'const t=require("/app/sbom/npm-ls.json");const out=[];const walk=(d)=>{for(const[n,v]of Object.entries(d||{})){if(v.version)out.push(n+"@"+v.version);walk(v.dependencies)}};walk(t.dependencies);console.log([...new Set(out)].sort().join("\n"))' > /app/sbom/packages.txt \
    && rm -rf /tmp/build-ca /root/.npm

# ---- mock-servicenow: the local stand-in for ServiceNow (test code, never shipped) --------------------
FROM build AS mock-servicenow
COPY test/fakes ./test/fakes
COPY deploy/mock-servicenow ./deploy/mock-servicenow
RUN groupadd --system --gid 10001 aag && useradd --system --uid 10001 --gid 10001 --no-create-home aag
USER 10001:10001
ENV HOST=0.0.0.0 PORT=8443
EXPOSE 8443
ENTRYPOINT ["node", "/src/node_modules/tsx/dist/cli.mjs", "/src/deploy/mock-servicenow/server.ts"]

# ---- runtime: the shipped image (the last stage, so a plain build makes it) ----------------------
FROM ${NODE_IMAGE} AS runtime
ENV NODE_ENV=production \
    HOST=0.0.0.0 \
    PORT=8787 \
    GATEWAY_AUDIT_FILE=/var/lib/agent-access-gateway/audit/audit.jsonl
# A fixed, unprivileged user. The root filesystem can be mounted read-only: the only place the gateway
# writes is the audit directory, which the deployment mounts as a volume.
# The base image ships npm, npx, corepack and yarn. Nothing here runs them (the entry point is node itself), so
# they are removed: a package manager in a running gateway is only a way to fetch and run other code.
RUN rm -rf /usr/local/lib/node_modules/npm /usr/local/lib/node_modules/corepack \
       /usr/local/bin/npm /usr/local/bin/npx /usr/local/bin/corepack \
       /usr/local/bin/yarn /usr/local/bin/yarnpkg /opt/yarn-* \
    && groupadd --system --gid 10001 aag \
    && useradd --system --uid 10001 --gid 10001 --no-create-home --shell /usr/sbin/nologin aag \
    && mkdir -p /var/lib/agent-access-gateway/audit \
    && chown -R 10001:10001 /var/lib/agent-access-gateway
WORKDIR /app
COPY --from=prod-deps /app/node_modules ./node_modules
COPY --from=prod-deps /app/sbom ./sbom
COPY --from=build /src/dist ./dist
COPY rulebook ./rulebook
COPY deploy/tools ./tools
# Plain SQL migrations for the shared Postgres state, applied by the gateway at start (dist/store/db.js reads ../../migrations).
COPY migrations ./migrations
COPY package.json ./
USER 10001:10001
EXPOSE 8787
VOLUME ["/var/lib/agent-access-gateway/audit"]
ENTRYPOINT ["node"]
CMD ["/app/dist/main.js"]
