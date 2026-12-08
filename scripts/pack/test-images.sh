#!/usr/bin/env bash
# CI only. Builds four images with an isolated synthetic pack; never publishes.
set -euo pipefail
cd "$(dirname "$0")/../.."
pack=packs; pack="$pack/runtime-smoke"
scratch=$(mktemp -d)
if [[ -e "$pack" ]]; then echo "$pack already exists" >&2; exit 1; fi
cleanup() { rm -rf "$pack" "$scratch"; for name in studio inspection render assembly; do docker image rm "baklot-runtime-smoke-$name" >/dev/null 2>&1 || true; done; }
trap cleanup EXIT
cp -R packs/starter "$pack"
# release.ts is a starter example with hardcoded pack paths; this is a separate synthetic pack.
bun -e 'const f=Bun.argv[1]; const s=await Bun.file(f).text(); await Bun.write(f,s.replaceAll("packs/starter", Bun.argv[2]))' "$pack/release.ts" "$pack"
bun -e 'const f=Bun.argv[1]; const p=await Bun.file(f).json(); p.id="runtime-smoke"; await Bun.write(f,JSON.stringify(p,null,2)+"\n")' "$pack/pack.json"
printf '%s\n' 'BAKLOT_UNDECLARED_RUNTIME_CANARY_761f709b' > "$pack/runtime-canary.txt"
bun run studio:build

for name in studio inspection render assembly; do
 case "$name" in
  studio) file=apps/studio/Dockerfile ;;
  *) file=packages/bridge/$name-worker.Dockerfile ;;
 esac
 docker build -f "$file" --build-arg PACK_DIR="$pack" --build-arg STUDIO_SOURCE_REVISION=0123456789abcdef0123456789abcdef01234567 -t "baklot-runtime-smoke-$name" .
 # Inspect all shipped layers, not just the merged filesystem.
 mkdir "$scratch/$name"
 docker save "baklot-runtime-smoke-$name" -o "$scratch/$name/image.tar"
 tar -xf "$scratch/$name/image.tar" -C "$scratch/$name"
 layers=0
 while IFS= read -r layer; do
  layers=$((layers + 1))
  if tar -tf "$layer" | grep -E '(^|/)(runtime-canary\.txt|runtime-smoke/release\.ts|runtime-smoke/catalog/sources/)' >/dev/null; then
   echo "undeclared pack content found in $name layer $layer" >&2; exit 1
  fi
 done < <(find "$scratch/$name" -name layer.tar -type f)
 if [[ "$layers" -eq 0 ]]; then echo "no image layers found for $name" >&2; exit 1; fi
 for root in /app /sandbox-root/app; do
  [[ "$name" == studio && "$root" == /sandbox-root/app ]] && continue
  docker run --rm --entrypoint bun -w "$root" "baklot-runtime-smoke-$name" -e '
   const {loadStudioPack}=await import(process.cwd()+"/packages/pipeline/src/hosted/studio/pack/load.ts");
   const {verifyProviderCatalog}=await import(process.cwd()+"/packages/pipeline/src/hosted/provider-catalog.ts");
   const pack=loadStudioPack(); if(pack.manifest.id!=="runtime-smoke") throw Error("wrong pack");
   verifyProviderCatalog({});
   if(await Bun.file(process.cwd()+"/"+"packs"+"/runtime-smoke/runtime-canary.txt").exists()) throw Error("canary shipped");
  '
 done
 if [[ "$name" == studio ]]; then
  docker run --rm --entrypoint bun -w /app "baklot-runtime-smoke-$name" -e '
   const {startDeployedStudio}=await import("/app/apps/studio/server/main.ts");
   const {MemoryStateDatabase}=await import("/app/packages/pipeline/src/hosted/memory-state.ts");
   const studio=await startDeployedStudio({PORT:"18080",STUDIO_PUBLIC_ORIGIN:"https://studio.example",STUDIO_GCP_PROJECT:"smoke-test",STUDIO_FIRESTORE_DATABASE:"studio",STUDIO_VAULT_MASTER_SECRET:"projects/smoke-test/secrets/master/versions/1",STUDIO_SOURCE_REVISION:"0123456789abcdef0123456789abcdef01234567"},{openDatabase:()=>new MemoryStateDatabase(),secrets:{access:async()=>Buffer.alloc(32,7)}});
   try {const r=await fetch(`http://127.0.0.1:${studio.port}/`); if(!r.ok || !(await r.text()).includes("<html")) throw Error(`startup returned ${r.status}`);} finally {await studio.close()}
  '
 fi
 if [[ "$name" != studio ]]; then
  # Start the real server module and exercise its HTTP/2 request path with an invalid request.
  docker run --rm --entrypoint bun -w /app "baklot-runtime-smoke-$name" -e '
   const names={inspection:"startInspectionServer",render:"startRenderServer",assembly:"startAssemblyServer"};
   const kind=process.argv[1]; const module=await import(`/app/packages/bridge/${kind}-worker/server.ts`);
   const server=await module[names[kind]](0,"127.0.0.1");
   try {
    const http2=await import("node:http2"); const client=http2.connect(`http://127.0.0.1:${server.port}`);
    const status=await new Promise((resolve,reject)=>{const req=client.request({":method":"POST",":path":"/invalid"}); req.on("response",h=>resolve(h[":status"])); req.on("error",reject); req.resume(); req.end();});
    client.close(); if(typeof status!=="number" || status < 400) throw Error(`unexpected worker status ${status}`);
   } finally {await server.close();}
  ' "$name"
 fi
 if [[ "$name" == inspection ]]; then
  docker run --rm --entrypoint bun -w /app "baklot-runtime-smoke-$name" -e '
   const {spawnSync}=await import("node:child_process"); const {createHash}=await import("node:crypto");
   const wave=spawnSync("ffmpeg",["-v","error","-f","lavfi","-i","sine=frequency=440:duration=1","-f","wav","-"]);
   if(wave.status!==0) throw Error("audio fixture failed");
   const digest="sha256:"+createHash("sha256").update(wave.stdout).digest("hex");
   const header=Buffer.from(JSON.stringify({operation:"probe_audio",sourceDigest:digest})).toString("base64url");
   const probe=spawnSync("bun",["run","packages/bridge/inspection-worker/decode.ts",header],{input:wave.stdout});
   if(probe.status!==0 || JSON.parse(probe.stdout.toString()).sourceDigest!==digest) throw Error("decoder probe failed");
  '
 fi
 if [[ "$name" == render || "$name" == assembly ]]; then
  docker run --rm --entrypoint bun -w /sandbox-root/app \
   --mount "type=bind,src=$(pwd)/scripts/pack/image-worker-smoke.ts,dst=/tmp/image-worker-smoke.ts,readonly" \
   "baklot-runtime-smoke-$name" /tmp/image-worker-smoke.ts "$name"
 fi
done
# Omit a real import while retaining a valid full source tree: the installed load must fail.
bun -e 'const f=Bun.argv[1]; const p=await Bun.file(f).json(); p.runtime=p.runtime.filter(x=>x!=="catalog/providers.json"); await Bun.write(f,JSON.stringify(p,null,2)+"\n")' "$pack/pack.json"
if docker build -f apps/studio/Dockerfile --build-arg PACK_DIR="$pack" -t baklot-runtime-smoke-missing . >"$scratch/missing.log" 2>&1; then
 docker image rm baklot-runtime-smoke-missing >/dev/null 2>&1 || true
 echo 'missing runtime import unexpectedly built' >&2; exit 1
fi
if ! grep -q 'providers.json' "$scratch/missing.log"; then echo 'missing import failed for an unrelated reason' >&2; exit 1; fi
echo 'image smoke passed'
