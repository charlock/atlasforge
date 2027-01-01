#!/usr/bin/env bash
# AtlasForge basemap pipeline: OSM PBF -> Planetiler -> PMTiles + manifest.
#
# BUILD-TIME ONLY. This script needs network (download planetiler.jar and,
# unless --pbf points at a local file, the OSM extract) and a Java 25+ (Planetiler v0.12; older Planetiler 21+).
# The runtime stack never runs it: Martin serves the finished .pmtiles
# from deploy/data/pmtiles/ fully offline (design doc ch. 3 / 14).
#
# Coordinate system: WGS84 single package (decision D1). A GCJ-02 package,
# if ever required, is a separate build from transformed source data --
# never a runtime per-tile offset (that produces seams and label drift).
#
# Examples:
#   pipeline/build-basemap.sh --name shanghai --area shanghai
#   pipeline/build-basemap.sh --name jiangsu --pbf-url https://download.geofabrik.de/asia/china/jiangsu-latest.osm.pbf
#   pipeline/build-basemap.sh --name park --pbf ./park.osm.pbf --bounds 121.47,31.22,121.53,31.26 --maxzoom 16
set -euo pipefail

SCRIPT_DIR="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"
ROOT_DIR="$(cd "${SCRIPT_DIR}/.." && pwd)"

NAME=""
AREA=""
PBF_URL=""
PBF_PATH=""
BOUNDS=""
MINZOOM=0
MAXZOOM=14
VERSION="$(date -u +%Y.%m.%d)"
OUT_DIR="${ROOT_DIR}/deploy/data/pmtiles"
WORK_DIR="${ROOT_DIR}/pipeline/.work"
PLANETILER_VERSION="${PLANETILER_VERSION:-latest}"
JAVA_MEM="${JAVA_MEM:-4g}"
DRY_RUN=0

usage() {
  cat <<'EOF'
Usage: build-basemap.sh --name <pkg> (--area <geofabrik-area> | --pbf-url <url> | --pbf <file>)
                        [--bounds minLon,minLat,maxLon,maxLat] [--minzoom N] [--maxzoom N]
                        [--version YYYY.MM.DD] [--out-dir DIR] [--dry-run]

  --name      package name, output is <out-dir>/<name>-<version>.pmtiles
  --area      Planetiler/Geofabrik area shortcut (e.g. shanghai, china);
              Planetiler downloads the extract itself (--download)
  --pbf-url   OSM PBF extract URL to download first (e.g. Geofabrik)
  --pbf       local OSM PBF file (fully offline build input)
  --bounds    clip to bbox (WGS84); omit for the whole extract
  --minzoom/--maxzoom  tile zoom range (default 0-14; city packages 0-16)
  --version   package version stamped into filename + manifest
  --dry-run   print the plan and exit without downloading or building

Environment: PLANETILER_VERSION (default latest), JAVA_MEM (default 4g),
             PLANETILER_JAR (path to a pre-downloaded jar; skips download)
EOF
}

while [[ $# -gt 0 ]]; do
  case "$1" in
    --name) NAME="$2"; shift 2 ;;
    --area) AREA="$2"; shift 2 ;;
    --pbf-url) PBF_URL="$2"; shift 2 ;;
    --pbf) PBF_PATH="$2"; shift 2 ;;
    --bounds) BOUNDS="$2"; shift 2 ;;
    --minzoom) MINZOOM="$2"; shift 2 ;;
    --maxzoom) MAXZOOM="$2"; shift 2 ;;
    --version) VERSION="$2"; shift 2 ;;
    --out-dir) OUT_DIR="$2"; shift 2 ;;
    --dry-run) DRY_RUN=1; shift ;;
    -h|--help) usage; exit 0 ;;
    *) echo "unknown argument: $1" >&2; usage >&2; exit 2 ;;
  esac
done

[[ -n "${NAME}" ]] || { echo "error: --name is required" >&2; exit 2; }
sources=0
[[ -n "${AREA}" ]] && sources=$((sources + 1))
[[ -n "${PBF_URL}" ]] && sources=$((sources + 1))
[[ -n "${PBF_PATH}" ]] && sources=$((sources + 1))
[[ "${sources}" -eq 1 ]] || {
  echo "error: exactly one of --area / --pbf-url / --pbf is required" >&2; exit 2; }

OUT_FILE="${OUT_DIR}/${NAME}-${VERSION}.pmtiles"
MANIFEST_FILE="${OUT_DIR}/${NAME}-${VERSION}.manifest.json"
JAR="${PLANETILER_JAR:-${WORK_DIR}/planetiler-${PLANETILER_VERSION}.jar}"

echo "AtlasForge basemap build (WGS84 single package, D1)"
echo "  package : ${NAME} ${VERSION}"
echo "  source  : ${AREA:+area=${AREA}}${PBF_URL:+url=${PBF_URL}}${PBF_PATH:+file=${PBF_PATH}}"
echo "  bounds  : ${BOUNDS:-<whole extract>}"
echo "  zoom    : ${MINZOOM}-${MAXZOOM}"
echo "  output  : ${OUT_FILE}"
echo "  manifest: ${MANIFEST_FILE}"

if [[ "${DRY_RUN}" -eq 1 ]]; then
  echo "dry-run: no download, no build."
  exit 0
fi

command -v java >/dev/null 2>&1 || {
  echo "error: java not found. Planetiler needs Java 25+ (Planetiler v0.12; older Planetiler 21+) on the BUILD machine" >&2
  echo "       (the runtime stack does not need Java). Install a JDK or use" >&2
  echo "       the prebuilt sample: deploy/data/pmtiles/lujiazui-sample.pmtiles" >&2
  exit 1; }
command -v python3 >/dev/null 2>&1 || { echo "error: python3 not found" >&2; exit 1; }

mkdir -p "${WORK_DIR}" "${OUT_DIR}"

# --- 1. planetiler.jar (build-time download; pin PLANETILER_VERSION in CI) ---
if [[ ! -f "${JAR}" ]]; then
  if [[ "${PLANETILER_VERSION}" == "latest" ]]; then
    JAR_URL="https://github.com/onthegomap/planetiler/releases/latest/download/planetiler.jar"
  else
    JAR_URL="https://github.com/onthegomap/planetiler/releases/download/${PLANETILER_VERSION}/planetiler.jar"
  fi
  echo "downloading Planetiler: ${JAR_URL}"
  curl -fL --retry 3 -o "${JAR}.tmp" "${JAR_URL}"
  mv "${JAR}.tmp" "${JAR}"
fi

# --- 2. OSM extract -----------------------------------------------------------
PLANETILER_ARGS=()
SOURCE_DESC=""
if [[ -n "${AREA}" ]]; then
  PLANETILER_ARGS+=(--download --area="${AREA}")
  SOURCE_DESC="OSM extract area=${AREA} via Planetiler/Geofabrik download"
elif [[ -n "${PBF_URL}" ]]; then
  PBF_PATH="${WORK_DIR}/$(basename "${PBF_URL}")"
  if [[ ! -f "${PBF_PATH}" ]]; then
    echo "downloading OSM PBF: ${PBF_URL}"
    curl -fL --retry 3 -o "${PBF_PATH}.tmp" "${PBF_URL}"
    mv "${PBF_PATH}.tmp" "${PBF_PATH}"
  fi
  SOURCE_DESC="OSM PBF ${PBF_URL}"
  PLANETILER_ARGS+=(--osm-path="${PBF_PATH}")
else
  [[ -f "${PBF_PATH}" ]] || { echo "error: PBF not found: ${PBF_PATH}" >&2; exit 1; }
  SOURCE_DESC="OSM PBF local file ${PBF_PATH}"
  PLANETILER_ARGS+=(--osm-path="${PBF_PATH}")
fi
[[ -n "${BOUNDS}" ]] && PLANETILER_ARGS+=(--bounds="${BOUNDS}")

# --- 3. cut tiles (OpenMapTiles schema, PMTiles output, atomic rename) -------
TMP_OUT="${WORK_DIR}/${NAME}-${VERSION}.pmtiles.tmp"
rm -f "${TMP_OUT}"
echo "running Planetiler (java -Xmx${JAVA_MEM})…"
java "-Xmx${JAVA_MEM}" -jar "${JAR}" \
  "${PLANETILER_ARGS[@]}" \
  --minzoom="${MINZOOM}" --maxzoom="${MAXZOOM}" \
  --output="${TMP_OUT}" \
  --force
mv "${TMP_OUT}" "${OUT_FILE}"

# --- 4. verify + manifest (version / bounds / zoom / sha256) -----------------
python3 "${SCRIPT_DIR}/verify_pmtiles.py" "${OUT_FILE}"
python3 "${SCRIPT_DIR}/make_manifest.py" "${OUT_FILE}" \
  --name "${NAME}" --version "${VERSION}" --crs "EPSG:4326" \
  --source "${SOURCE_DESC}; Planetiler ${PLANETILER_VERSION}, OpenMapTiles schema; © OpenStreetMap contributors (ODbL)" \
  --out "${MANIFEST_FILE}"

echo "done: ${OUT_FILE}"
echo "next: point Martin at ${OUT_DIR} (or copy the package + manifest into the"
echo "      offline deployment bundle) and update the basemap version pointer;"
echo "      keep the previous package for rollback. Runtime needs no network."
