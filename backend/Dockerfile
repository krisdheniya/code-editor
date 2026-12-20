FROM node:22-alpine

# dockerode connects directly to the mounted socket.


WORKDIR /app

COPY package*.json ./
RUN npm ci

COPY . .
RUN npm run build

EXPOSE 3001

CMD ["npm", "start"]
