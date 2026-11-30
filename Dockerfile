FROM node:22-slim

# util-linux 提供 flock（要有 -w 與 -c）；帳號鎖就靠它。
RUN apt-get update \
    && apt-get install -y --no-install-recommends util-linux ca-certificates \
    && apt-get clean \
    && rm -rf /var/lib/apt/lists/*

# 以非 root 的使用者執行，uid／gid 預設 1000，要跟主機上擁有帳號 home、鎖檔、data 的使用者一致，
# 掛進來的檔案才讀寫得動。基底映像本來就有一個 uid 1000 的 node 使用者，先移除再建立。
ARG APP_UID=1000
ARG APP_GID=1000
RUN (userdel -r node 2>/dev/null || true) \
    && (groupdel node 2>/dev/null || true) \
    && groupadd -g ${APP_GID} app \
    && useradd -m -u ${APP_UID} -g ${APP_GID} -d /var/lib/app -s /bin/bash app

WORKDIR /app
COPY package.json ./
COPY src ./src
RUN mkdir -p /app/data && chown -R ${APP_UID}:${APP_GID} /app

# agy 不放進映像：由主機把安裝資料夾掛到 /opt/agy/bin（見 docker-compose.yml），這裡只把它放進 PATH。
ENV PATH="/opt/agy/bin:${PATH}"
# 容器內監聽所有介面，讓同一個 docker 網路的其他容器（例如 nginx）連得到；對外只由 compose 的 ports 決定。
ENV GATEWAY_HOST=0.0.0.0
ENV GATEWAY_CONFIG=/app/conf/config.json

USER app:app
EXPOSE 8790

HEALTHCHECK --interval=30s --timeout=5s --start-period=15s --retries=3 \
    CMD node -e "fetch('http://127.0.0.1:8790/health').then(r=>process.exit(r.ok?0:1),()=>process.exit(1))"

CMD ["node","src/server.mjs"]
