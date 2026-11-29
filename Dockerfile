FROM node:24-slim

# Garantiza codificación UTF-8 en el entorno del contenedor
ENV LANG=C.UTF-8
ENV LANGUAGE=C.UTF-8
ENV LC_ALL=C.UTF-8

# Crea el directorio de trabajo dentro del contenedor
WORKDIR /app

# Copia los archivos de configuración de dependencias
COPY package*.json ./

# Instala herramientas de compilación para dependencias nativas (raknet-native, better-sqlite3)
RUN apt-get update && apt-get install -y python3 make g++ cmake tar && rm -rf /var/lib/apt/lists/*

# Instala las dependencias. 
# Nota: node:24-slim es ideal para better-sqlite3 porque ya incluye soporte glibc.
RUN npm install

# Copia el resto de los archivos del proyecto al contenedor
COPY . .

# Expone los puertos necesarios:
# 53 UDP    -> Servidor DNS para interceptar llamadas de consola
# 19132 TCP -> Señalización HTTP NetherNet (Minecraft Bedrock 1.26.60+)
# 19132 UDP -> WebRTC UDP Mux NetherNet / RakNet Proxy de Minecraft Bedrock
# 3000 TCP  -> API REST para administrar la base de datos
EXPOSE 53/udp
EXPOSE 19132/tcp
EXPOSE 19132/udp
EXPOSE 3000/tcp

# Ejecuta el proyecto al iniciar el contenedor
CMD ["node", "index.js"]
