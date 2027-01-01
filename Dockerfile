FROM node:22-bookworm-slim
WORKDIR /app
RUN apt-get update && apt-get install -y --no-install-recommends \
      openssh-client python3 xvfb x11vnc freerdp2-x11 ca-certificates \
    && rm -rf /var/lib/apt/lists/* \
    && mkdir -p /data && chown 1000:1000 /data
COPY --chown=1000:1000 package.json llms.txt NOTICE LICENSE ./
COPY --chown=1000:1000 manifest ./manifest
COPY --chown=1000:1000 src ./src
USER 1000:1000
ENV NODE_ENV=production
ENV HOME=/tmp
ENV KEYHELM_HOST=0.0.0.0
ENV KEYHELM_PORT=8806
ENV KEYHELM_DATA_DIR=/data
EXPOSE 8806
HEALTHCHECK --interval=30s --timeout=5s --start-period=5s --retries=3 \
  CMD node -e "fetch('http://127.0.0.1:' + (process.env.KEYHELM_PORT || 8806) + '/health').then(r => process.exit(r.ok ? 0 : 1)).catch(() => process.exit(1))"
CMD ["node", "src/server/broker.mjs"]
