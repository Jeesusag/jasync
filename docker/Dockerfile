FROM golang:1.26.11@sha256:dd1390438221f8eeb6ac8d2c298a22a55a7212a09d2e66bee100f6103e036d62 AS build
WORKDIR /src
COPY server/go.mod server/go.sum ./
RUN go mod download
COPY server/ ./
RUN CGO_ENABLED=0 go build -trimpath -o /out/jasync-api ./cmd/jasync-api && CGO_ENABLED=0 go build -trimpath -o /out/jasync-admin ./cmd/jasync-admin && CGO_ENABLED=0 go build -trimpath -o /out/jasync-health ./cmd/jasync-health

FROM scratch
COPY --from=build /etc/ssl/certs/ca-certificates.crt /etc/ssl/certs/ca-certificates.crt
COPY --from=build /out/ /
COPY --from=build /src/third_party/ /licenses/
USER 65532:65532
ENTRYPOINT ["/jasync-api"]
