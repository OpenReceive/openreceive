# Build from the repository root (compose.yml sets the context): until the
# OpenReceive packages are on NuGet, the app references the engine's projects
# by path. Once they are, `dotnet add package OpenReceive.AspNetCore` replaces
# the reference and this folder builds on its own.
FROM mcr.microsoft.com/dotnet/sdk:10.0 AS build
WORKDIR /src
COPY packages/dotnet/Directory.Build.props packages/dotnet/OpenReceive.Packaging.props packages/dotnet/icon.png packages/dotnet/
COPY packages/dotnet/OpenReceive/ packages/dotnet/OpenReceive/
COPY packages/dotnet/OpenReceive.AspNetCore/ packages/dotnet/OpenReceive.AspNetCore/
# The agent skills `openreceive skills` writes out are embedded in OpenReceive.AspNetCore.
COPY skills/ skills/
COPY examples/aspnetcore-starter/AspNetCoreStarter.csproj examples/aspnetcore-starter/
RUN dotnet restore examples/aspnetcore-starter/AspNetCoreStarter.csproj
COPY examples/aspnetcore-starter/ examples/aspnetcore-starter/
RUN dotnet publish examples/aspnetcore-starter/AspNetCoreStarter.csproj -c Release -o /app --no-restore

# The standalone checkout (one ES module and its stylesheet) from the GitHub
# release that matches the engine's version. No JavaScript build needed.
ARG OPENRECEIVE_VERSION
RUN version="${OPENRECEIVE_VERSION:-$(sed -n 's:.*<Version>\(.*\)</Version>.*:\1:p' packages/dotnet/OpenReceive.AspNetCore/OpenReceive.AspNetCore.csproj)}" \
    && mkdir -p /app/wwwroot/openreceive-checkout \
    && curl -fsSL "https://github.com/OpenReceive/openreceive/releases/download/v${version}/standalone-checkout-${version}.tar.gz" \
       | tar -xz -C /app/wwwroot/openreceive-checkout --strip-components=1

FROM mcr.microsoft.com/dotnet/aspnet:10.0
WORKDIR /app
COPY --from=build /app ./
# The SQLite file lives in the data volume, owned by the image's non-root user.
RUN mkdir -p /data && chown "$APP_UID" /data
USER $APP_UID
ENV ASPNETCORE_HTTP_PORTS=8080 \
    ConnectionStrings__Shop="Data Source=/data/shop.sqlite3"
EXPOSE 8080
# The tables are created at start (idempotent), then Kestrel serves the shop.
ENTRYPOINT ["dotnet", "AspNetCoreStarter.dll"]
