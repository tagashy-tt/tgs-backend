FROM node:22-bookworm-slim
# ffmpeg: deadframes/subtítulos · python3 + onnxruntime: upscale de imágenes (Real-ESRGAN en CPU)
RUN apt-get update \
 && apt-get install -y --no-install-recommends ffmpeg python3 python3-pip \
 && pip3 install --no-cache-dir --break-system-packages onnxruntime numpy pillow \
 && apt-get purge -y python3-pip && apt-get autoremove -y \
 && rm -rf /var/lib/apt/lists/* /root/.cache
WORKDIR /app
COPY package*.json ./
RUN npm install --omit=dev
COPY src ./src
COPY sql ./sql
COPY tools ./tools
COPY models ./models
ENV NODE_ENV=production
EXPOSE 3000
CMD ["npm", "start"]
