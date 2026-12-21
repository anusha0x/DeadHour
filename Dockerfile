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

# Install Python test runner dependencies in the isolated venv
COPY sample-target/requirements.txt ./sample-target/requirements.txt
RUN pip install --no-cache-dir -r sample-target/requirements.txt

# Install Node.js dependencies
COPY package*.json ./
RUN npm ci

# Copy repository files
COPY . .

# Ensure runtime directories exist and soak script is executable
RUN mkdir -p runs reports state && chmod +x scripts/soak-6h.sh

CMD ["node", "src/index.ts", "--dry-run"]
