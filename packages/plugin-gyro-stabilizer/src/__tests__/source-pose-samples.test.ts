import { expect, test } from "bun:test";

// Run mocks in an isolated module realm: other suites use the real telemetry store.
test("pose sampling isolates clip configurations, rejects uncovered time, and releases contexts", async () => {
	// Dynamic imports in this child intentionally bind the mocked telemetry store before loading the session owner.
	const child = Bun.spawn(
		[
			process.execPath,
			"--eval",
			`
import { mock } from 'bun:test';
import assert from 'node:assert/strict';
const real = await import('@rimecut/media-telemetry');
mock.module('@rimecut/media-telemetry', () => ({ ...real, loadQuaternions:async()=>[{timestamp_us:100000,w:1,x:0,y:0,z:0},{timestamp_us:2000000,w:0,x:0,y:0,z:1}] }));
const { sampleSourcePose, releaseSourcePoseSamples }=await import('./packages/plugin-gyro-stabilizer/src/source-pose-samples.ts');
const { setGyroSessionProviders, getGyroPoseSession }=await import('./packages/plugin-gyro-stabilizer/src/pose-sessions.ts');
const catalog={modes:['offline'],fusion:[{id:'gyro',label:'gyro',wasmMethod:1,modes:['offline'],gravityAssist:false}],smoothing:[{id:'plain',label:'plain',wasmMethod:0,modes:['offline'],scope:'all'}],defaults:{mode:'offline',fusion:'gyro',smoothing:'plain',panoramaSmoothing:'plain'}};
let created=0,released=0;
const disposed=Promise.withResolvers();
const fusion={methodCatalog:catalog,supportedMethods:[1],integrate:async({assetId})=>({id:String(++created),assetId,payload:{}}),reintegrate(){},updateParams(s,p){s.payload.params=p},async prepareFrame(s,t){await Promise.resolve();s.payload.t=t},getSourceOrientation(s){const a=(s.payload.t/1e6-s.payload.params.syncOffset/1000)/2;return [Math.cos(a),0,0,Math.sin(a)]},getCorrection(){return [1,0,0,0]},getRollingShutterCorrections(){},getFrameTransform(){},release(){released++;if(released===2)disposed.resolve()}};
setGyroSessionProviders({fusion,filter:{methodCatalog:catalog,supportedMethods:[],smooth:async()=>{}}});
const asset={id:'pose-test',width:64,height:32,fps:30,duration:2,gyro:{hasQuaternions:true}};
const p={'gyro.enabled':false};
assert.equal(await sampleSourcePose(asset.id,asset,p,0),null);
const [a,b,c]=await Promise.all([sampleSourcePose(asset.id,asset,p,500000),sampleSourcePose(asset.id,asset,{'gyro.syncOffset':100},500000),sampleSourcePose(asset.id,asset,p,1000000)]);
assert.ok(a&&b&&c);
assert.ok(Math.abs(a.orientation[3]-Math.sin(.25))<1e-12);
assert.ok(Math.abs(b.orientation[3]-Math.sin(.2))<1e-12);
assert.ok(Math.abs(c.orientation[3]-Math.sin(.5))<1e-12);
assert.equal(created,2);
assert.equal(getGyroPoseSession(asset.id),undefined);
assert.equal(await sampleSourcePose(asset.id,asset,p,2100000),null);
releaseSourcePoseSamples();await disposed.promise;assert.equal(released,2);
setGyroSessionProviders(null);
console.log('pose contexts verified');
`,
		],
		{ cwd: process.cwd(), stdout: "pipe", stderr: "pipe" },
	);
	const [out, err, code] = await Promise.all([
		new Response(child.stdout).text(),
		new Response(child.stderr).text(),
		child.exited,
	]);
	if (code !== 0) throw new Error(err || out);
	expect(out).toContain("pose contexts verified");
});

test("current-orientation-only sources interpolate through the Public WASM provider", async () => {
	const child = Bun.spawn(
		[
			process.execPath,
			"--eval",
			`
import {mock} from 'bun:test';
import assert from 'node:assert/strict';
import {readFileSync} from 'node:fs';
const telemetry=await import('@rimecut/media-telemetry');
const track=[{timestamp_us:100000,w:1,x:0,y:0,z:0},{timestamp_us:1100000,w:Math.cos(.5),x:0,y:0,z:Math.sin(.5)}];
mock.module('@rimecut/media-telemetry',()=>({...telemetry,loadCurrentOrientations:async()=>track,loadQuaternions:async()=>null,loadImuSamples:async()=>null,loadExposureTrack:async()=>[]}));
const {setGyroWasmAssetService}=await import('./packages/gyro-engine-wasm/src/index.ts');
setGyroWasmAssetService({resolve:p=>p,read:async()=>readFileSync('./packages/gyro-engine-wasm/wasm/pkg/gyro_stabilizer_bg.wasm')});
const {gyroFusionProvider,gyroFilterProvider}=await import('./packages/provider-gyro/src/index.ts');
const {setGyroSessionProviders}=await import('./packages/plugin-gyro-stabilizer/src/pose-sessions.ts');
const {sampleSourcePose,releaseSourcePoseSamples}=await import('./packages/plugin-gyro-stabilizer/src/source-pose-samples.ts');
setGyroSessionProviders({fusion:gyroFusionProvider,filter:gyroFilterProvider});
const asset={id:'current-only',width:64,height:48,fps:30,duration:1.2,gyro:{hasImu:false,hasQuaternions:false,hasCurrentOrientations:true}};
try {
 const q=await sampleSourcePose(asset.id,asset,{'gyro.enabled':false},600000);
 assert.ok(q);
 assert.ok(Math.abs(q.orientation[0]-Math.cos(.25))<1e-8,JSON.stringify(q));
 assert.ok(Math.abs(q.orientation[3]-Math.sin(.25))<1e-8,JSON.stringify(q));
 assert.equal(await sampleSourcePose(asset.id,asset,{},1200000),null);
 const invalidAnchor={...asset,gyro:{...asset.gyro,frameTimestampAnchor:'invalid'}};
 assert.equal(await sampleSourcePose(asset.id,invalidAnchor,{},0),null);
 assert.deepEqual(await sampleSourcePose(asset.id,invalidAnchor,{'gyro.enabled':false},600000),q);
} finally { releaseSourcePoseSamples();setGyroSessionProviders(null); }
`,
		],
		{ cwd: process.cwd(), stdout: "pipe", stderr: "pipe" },
	);
	const [out, err, code] = await Promise.all([
		new Response(child.stdout).text(),
		new Response(child.stderr).text(),
		child.exited,
	]);
	if (code !== 0) throw new Error(err || out);
});
