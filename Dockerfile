FROM python:3.12-alpine
RUN apk add --no-cache openssh-client bash coreutils tar gzip
WORKDIR /app
COPY . /app
EXPOSE 8090
ENV PORT=8090
CMD ["python3", "-u", "server.py"]
