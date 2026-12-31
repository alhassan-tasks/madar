FROM golang:1.25-alpine AS build
WORKDIR /src
COPY go.mod go.sum ./
RUN go mod download
COPY . .
RUN CGO_ENABLED=0 go build -trimpath -ldflags "-s -w" -o /madar .

FROM alpine:3.20
RUN adduser -D -u 10001 madar
WORKDIR /app
COPY --from=build /madar /app/madar
USER madar
ENV PORT=8080
EXPOSE 8080
CMD ["/app/madar"]
