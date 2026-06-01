#!/usr/bin/env bash
# Build the extension and assemble a .vsix (a standard OPC/zip package).
# Self-contained — avoids @vscode/vsce, whose recent versions need Node 20+.
set -euo pipefail
cd "$(dirname "$0")/.."

read_field() { node -p "(require('./package.json').$1)||''"; }
NAME=$(read_field name)
VERSION=$(read_field version)
PUBLISHER=$(read_field publisher)
ENGINE=$(read_field "engines.vscode")
DESC=$(read_field description)
DISPLAY=$(node -p "require('./package.json').displayName||require('./package.json').name")
VSIX="${NAME}-${VERSION}.vsix"

echo "Building bundles…"
node esbuild.js >/dev/null

STAGE=".vsix-stage"
rm -rf "$STAGE" "$VSIX"
mkdir -p "$STAGE/extension/dist" "$STAGE/extension/media"

# Runtime files only — dist/ is fully bundled, so no node_modules/vendor needed.
cp package.json "$STAGE/extension/"
[ -f README.md ] && cp README.md "$STAGE/extension/"
[ -f LICENSE ] && cp LICENSE "$STAGE/extension/"
cp dist/extension.js dist/webview.js "$STAGE/extension/dist/"
cp media/style.css "$STAGE/extension/media/"

cat > "$STAGE/[Content_Types].xml" <<'XML'
<?xml version="1.0" encoding="utf-8"?>
<Types xmlns="http://schemas.openxmlformats.org/package/2006/content-types">
  <Default Extension="json" ContentType="application/json"/>
  <Default Extension="js" ContentType="application/javascript"/>
  <Default Extension="css" ContentType="text/css"/>
  <Default Extension="md" ContentType="text/markdown"/>
  <Default Extension="vsixmanifest" ContentType="text/xml"/>
</Types>
XML

cat > "$STAGE/extension.vsixmanifest" <<XML
<?xml version="1.0" encoding="utf-8"?>
<PackageManifest Version="2.0.0" xmlns="http://schemas.microsoft.com/developer/vsx-schema/2011">
  <Metadata>
    <Identity Language="en-US" Id="${NAME}" Version="${VERSION}" Publisher="${PUBLISHER}" />
    <DisplayName>${DISPLAY}</DisplayName>
    <Description xml:space="preserve">${DESC}</Description>
    <Categories>Other</Categories>
    <Properties>
      <Property Id="Microsoft.VisualStudio.Code.Engine" Value="${ENGINE}" />
    </Properties>
  </Metadata>
  <Installation>
    <InstallationTarget Id="Microsoft.VisualStudio.Code" />
  </Installation>
  <Dependencies/>
  <Assets>
    <Asset Type="Microsoft.VisualStudio.Code.Manifest" Path="extension/package.json" Addressable="true" />
  </Assets>
</PackageManifest>
XML

( cd "$STAGE" && zip -r -X "../$VSIX" '[Content_Types].xml' extension.vsixmanifest extension >/dev/null )
rm -rf "$STAGE"
echo "Created $VSIX ($(du -h "$VSIX" | cut -f1))"
