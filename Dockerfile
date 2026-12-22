FROM node:22-bookworm-slim

ENV DEBIAN_FRONTEND=noninteractive \
    VIRTUAL_ENV=/opt/venv \
    PATH="/opt/venv/bin:${PATH}" \
    DEADHOUR_PYTHON_BIN=/opt/venv/bin/python

RUN apt-get update \
    && apt-get install -y --no-install-recommends python3 python3-venv python3-pip git \
    && rm -rf /var/lib/apt/lists/* \
    && python3 -m venv "${VIRTUAL_ENV}"

WORKDIR /app

# Install pinned Python test runner wheels only (hash-locked, no source setup scripts)
COPY sample-target/requirements.txt ./sample-target/requirements.txt
RUN pip install --no-cache-dir --only-binary :all: --require-hashes -r sample-target/requirements.txt

# Install Node.js dependencies without running lifecycle scripts
COPY package.json package-lock.json ./
RUN npm ci --ignore-scripts

# Copy only required project files (never recursive COPY . .)
COPY --chown=node:node src ./src
COPY --chown=node:node sample-target ./sample-target
COPY --chown=node:node scripts ./scripts
COPY --chown=node:node tsconfig.json README.md LICENSE ./

# Ensure runtime directories exist, are owned by non-root user, and soak script is executable
RUN mkdir -p runs reports state \
    && chown -R node:node /app "${VIRTUAL_ENV}" \
    && chmod +x scripts/soak-6h.sh

USER node

CMD ["node", "src/index.ts", "--dry-run"]
