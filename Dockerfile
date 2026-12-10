FROM golang:1.24-alpine AS builder
RUN apk add --no-cache git make
WORKDIR /src
COPY go.mod go.sum ./
RUN go mod download
COPY . .
RUN CGO_ENABLED=0 make build && mv yasuser /yasuser

FROM alpine:3.21
RUN apk add --no-cache ca-certificates
COPY --from=builder /yasuser /usr/local/bin/
COPY config.yml /etc/yasuser-config.yml
VOLUME [ "/data" ]
CMD [ "yasuser", "-c", "/etc/yasuser-config.yml" ]
