# 微信AI助手 — 腾讯云托管（CloudBase Run / 微信云托管）部署镜像
# 业务代码零第三方依赖，仅 cos-nodejs-sdk-v5 用于会员数据同步
FROM node:22-alpine

WORKDIR /app
ENV NODE_ENV=production
ENV PORT=80
ENV DATA_DIR=/app/data-runtime
ENV EXPORT_DIR=/app/data-cache/exports

# 依赖层（仅 COS SDK，利用层缓存）
COPY package.json ./
RUN npm install --omit=dev --no-audit --no-fund && npm cache clean --force

# 业务代码
COPY server.mjs admin.html ./
COPY lib ./lib

# 运行目录（容器内可写；COS 中暂无数据时也能正常启动，等待首次上传）
RUN mkdir -p /app/data-runtime /app/data-cache/exports/订单数据

EXPOSE 80
CMD ["node", "server.mjs"]
