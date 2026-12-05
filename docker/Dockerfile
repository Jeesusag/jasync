FROM golang:1.26.1 AS build
WORKDIR /src
COPY server/go.mod server/go.sum ./
RUN go mod download
COPY server/ ./
RUN CGO_ENABLED=0 go build -trimpath -o /out/jasync-api ./cmd/jasync-api && CGO_ENABLED=0 go build -trimpath -o /out/jasync-admin ./cmd/jasync-admin && CGO_ENABLED=0 go build -trimpath -o /out/jasync-health ./cmd/jasync-health

FROM scratch
COPY --from=build /etc/ssl/certs/ca-certificates.crt /etc/ssl/certs/ca-certificates.crt
COPY --from=build /out/ /
USER 65532:65532
ENTRYPOINT ["/jasync-api"]
