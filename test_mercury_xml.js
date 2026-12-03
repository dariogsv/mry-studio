/**
 * test_mercury_xml.js — Automated verification for deterministic Mercury XML/ZIP import
 *
 * Tests:
 *  1) Synthetic Mercury 7.0 ZIP-compressed SPN XML (DEFLATE + Data Descriptor + XStream XPath refs)
 *  2) Synthetic re-obfuscated XML (ALL abcde.* class & field tags randomized) -> verifies Tier 2 structural fallback!
 *  3) Real Mercury XML files on disk (if present in TCC / Mercury installation)
 */
const fs = require("fs");
const zlib = require("zlib");
const assert = require("assert");
const MryCore = require("./mry-core.js");
const MercuryXml = require("./mercury-xml.js");

function buildZipBuffer(entryName, contentUtf8) {
  const nameBuf = Buffer.from(entryName, "utf8");
  const rawBuf = Buffer.from(contentUtf8, "utf8");
  const compBuf = zlib.deflateRawSync(rawBuf);

  // Local file header (with data-descriptor flag bit 3 = 0x0008 and zeroed sizes, matching Java ZipOutputStream!)
  const lh = Buffer.alloc(30 + nameBuf.length);
  lh.writeUInt32LE(0x04034b50, 0);
  lh.writeUInt16LE(20, 4);
  lh.writeUInt16LE(0x0008, 6); // data descriptor flag
  lh.writeUInt16LE(8, 8); // deflate
  lh.writeUInt32LE(0, 18); // compSize = 0 in local header
  lh.writeUInt32LE(0, 22); // uncompSize = 0 in local header
  lh.writeUInt16LE(nameBuf.length, 26);
  lh.writeUInt16LE(0, 28);
  nameBuf.copy(lh, 30);

  // Data descriptor (16 bytes)
  const dd = Buffer.alloc(16);
  dd.writeUInt32LE(0x08074b50, 0);
  dd.writeUInt32LE(0, 4);
  dd.writeUInt32LE(compBuf.length, 8);
  dd.writeUInt32LE(rawBuf.length, 12);

  const cdOffset = lh.length + compBuf.length + dd.length;

  // Central directory header
  const cd = Buffer.alloc(46 + nameBuf.length);
  cd.writeUInt32LE(0x02014b50, 0);
  cd.writeUInt16LE(20, 4);
  cd.writeUInt16LE(20, 6);
  cd.writeUInt16LE(0x0008, 8);
  cd.writeUInt16LE(8, 10);
  cd.writeUInt32LE(compBuf.length, 20);
  cd.writeUInt32LE(rawBuf.length, 24);
  cd.writeUInt16LE(nameBuf.length, 28);
  cd.writeUInt32LE(0, 42); // localHeaderOff
  nameBuf.copy(cd, 46);

  // End of central directory
  const eocd = Buffer.alloc(22);
  eocd.writeUInt32LE(0x06054b50, 0);
  eocd.writeUInt16LE(1, 8);
  eocd.writeUInt16LE(1, 10);
  eocd.writeUInt32LE(cd.length, 12);
  eocd.writeUInt32LE(cdOffset, 16);

  return Buffer.concat([lh, compBuf, dd, cd, eocd]);
}

const SAMPLE_SPN_XML = `<com.local.entities.ProjectDesdac>
  <FDXD43pkpmKenzTqtw4q>DemoSynthetic</FDXD43pkpmKenzTqtw4q>
  <ZhtdCmZro6yfqW1YjvaY>7</ZhtdCmZro6yfqW1YjvaY>
  <ETxMy0IGUpk2glyvuaPz>
    <abcde.hDGieznhZjSwv9C0Wu2I>
      <yWmtn6d2doiKX4QxaSdU>SPN 1</yWmtn6d2doiKX4QxaSdU>
      <ZhtdCmZro6yfqW1YjvaY>
        <jbFGuZwO3YVVN4TUFxMv>
          <abcde.A2MdclfIIoMRhyjDBH22>
            <Szzuzda1Wy8znaA6m5P>Idle</Szzuzda1Wy8znaA6m5P>
            <YYqi7YMkywwjRFe5Kim>2</YYqi7YMkywwjRFe5Kim>
            <mO9gdYnZSuJR1LmL3vFI>N_Init</mO9gdYnZSuJR1LmL3vFI>
            <FDXD43pkpmKenzTqtw4q class="java.awt.geom.Point2D$Double"><x>1.0</x><y>1.0</y></FDXD43pkpmKenzTqtw4q>
            <ZhtdCmZro6yfqW1YjvaY class="java.awt.Point"><x>150</x><y>150</y></ZhtdCmZro6yfqW1YjvaY>
            <jbFGuZwO3YVVN4TUFxMv>N_Init</jbFGuZwO3YVVN4TUFxMv>
          </abcde.A2MdclfIIoMRhyjDBH22>
          <abcde.A2MdclfIIoMRhyjDBH22>
            <Szzuzda1Wy8znaA6m5P>Busy</Szzuzda1Wy8znaA6m5P>
            <YYqi7YMkywwjRFe5Kim>0</YYqi7YMkywwjRFe5Kim>
            <FDXD43pkpmKenzTqtw4q class="java.awt.geom.Point2D$Double"><x>3.0</x><y>1.0</y></FDXD43pkpmKenzTqtw4q>
            <ZhtdCmZro6yfqW1YjvaY class="java.awt.Point"><x>450</x><y>150</y></ZhtdCmZro6yfqW1YjvaY>
            <jbFGuZwO3YVVN4TUFxMv>0</jbFGuZwO3YVVN4TUFxMv>
          </abcde.A2MdclfIIoMRhyjDBH22>
        </jbFGuZwO3YVVN4TUFxMv>
        <LCIws3JWF5lWCjhafOk>
          <abcde.D0ykUwKwqzv341NC8ghj>
            <Szzuzda1Wy8znaA6m5P defined-in="abcde.HsEpPsQMaYq5MsDD3JIJ">Start</Szzuzda1Wy8znaA6m5P>
            <YYqi7YMkywwjRFe5Kim defined-in="abcde.HsEpPsQMaYq5MsDD3JIJ">INFINITY_SERVER</YYqi7YMkywwjRFe5Kim>
            <mO9gdYnZSuJR1LmL3vFI defined-in="abcde.HsEpPsQMaYq5MsDD3JIJ">RACE_WITH_ENABLING_MEMORY</mO9gdYnZSuJR1LmL3vFI>
            <yWmtn6d2doiKX4QxaSdU>
              <abcde.DW9DPfrq2u1ZZdUfrvqA>
                <Szzuzda1Wy8znaA6m5P defined-in="abcde.TdOCYFwdcKS9F2mYfYmM">12</Szzuzda1Wy8znaA6m5P>
                <YYqi7YMkywwjRFe5Kim reference="../../../../../jbFGuZwO3YVVN4TUFxMv/abcde.A2MdclfIIoMRhyjDBH22"/>
                <mO9gdYnZSuJR1LmL3vFI>1</mO9gdYnZSuJR1LmL3vFI>
              </abcde.DW9DPfrq2u1ZZdUfrvqA>
            </yWmtn6d2doiKX4QxaSdU>
            <jbFGuZwO3YVVN4TUFxMv>
              <abcde.PZevL9oYvuu91svdaxo>
                <Szzuzda1Wy8znaA6m5P defined-in="abcde.TdOCYFwdcKS9F2mYfYmM">12</Szzuzda1Wy8znaA6m5P>
                <YYqi7YMkywwjRFe5Kim reference="../../../../../jbFGuZwO3YVVN4TUFxMv/abcde.A2MdclfIIoMRhyjDBH22[2]"/>
                <mO9gdYnZSuJR1LmL3vFI>1</mO9gdYnZSuJR1LmL3vFI>
              </abcde.PZevL9oYvuu91svdaxo>
            </jbFGuZwO3YVVN4TUFxMv>
            <LCIws3JWF5lWCjhafOk class="java.awt.geom.Point2D$Double"><x>2.0</x><y>1.0</y></LCIws3JWF5lWCjhafOk>
            <Szzuzda1Wy8znaA6m5P class="org.modcs.tools.spn.simulator.randomvariates.DeterministicRandomVariateGenerator">
              <YYqi7YMkywwjRFe5Kim>
                <entry>
                  <string>Value</string>
                  <org.modcs.tools.spn.simulator.randomvariates.ExpressionRandomParameterProvider>
                    <Szzuzda1Wy8znaA6m5P><YYqi7YMkywwjRFe5Kim>tDelay</YYqi7YMkywwjRFe5Kim></Szzuzda1Wy8znaA6m5P>
                  </org.modcs.tools.spn.simulator.randomvariates.ExpressionRandomParameterProvider>
                </entry>
              </YYqi7YMkywwjRFe5Kim>
            </Szzuzda1Wy8znaA6m5P>
            <ZhtdCmZro6yfqW1YjvaY>1</ZhtdCmZro6yfqW1YjvaY>
          </abcde.D0ykUwKwqzv341NC8ghj>
        </LCIws3JWF5lWCjhafOk>
        <KuQjagj4MdTpQIi0Ohsd>
          <abcde.EUvYgVl5kneaSPSsWHDb>
            <Szzuzda1Wy8znaA6m5P>Util</Szzuzda1Wy8znaA6m5P>
            <mO9gdYnZSuJR1LmL3vFI>P{#Busy>0}</mO9gdYnZSuJR1LmL3vFI>
          </abcde.EUvYgVl5kneaSPSsWHDb>
        </KuQjagj4MdTpQIi0Ohsd>
        <Z0WbnSGepwFh9BHWDA0g>
          <abcde.jUXk7RQuOGb3SdQtr4pr>
            <Szzuzda1Wy8znaA6m5P>N_Init</Szzuzda1Wy8znaA6m5P>
            <YYqi7YMkywwjRFe5Kim>INTEGER</YYqi7YMkywwjRFe5Kim>
            <mO9gdYnZSuJR1LmL3vFI>3</mO9gdYnZSuJR1LmL3vFI>
          </abcde.jUXk7RQuOGb3SdQtr4pr>
          <abcde.jUXk7RQuOGb3SdQtr4pr>
            <Szzuzda1Wy8znaA6m5P>tDelay</Szzuzda1Wy8znaA6m5P>
            <YYqi7YMkywwjRFe5Kim>DOUBLE</YYqi7YMkywwjRFe5Kim>
            <mO9gdYnZSuJR1LmL3vFI>1.5</mO9gdYnZSuJR1LmL3vFI>
          </abcde.jUXk7RQuOGb3SdQtr4pr>
        </Z0WbnSGepwFh9BHWDA0g>
      </ZhtdCmZro6yfqW1YjvaY>
    </abcde.hDGieznhZjSwv9C0Wu2I>
  </ETxMy0IGUpk2glyvuaPz>
</com.local.entities.ProjectDesdac>`;

(async () => {
  // Test 1: ZIP-compressed Mercury 7.0 XML with Data Descriptor
  const zipBuf = buildZipBuffer("DemoSynthetic.xml", SAMPLE_SPN_XML);
  const r1 = await MercuryXml.importMercuryXml(zipBuf, { mryCore: MryCore });
  assert.strictEqual(r1.ok, true, "ZIP XML import failed: " + r1.error);
  assert.strictEqual(r1.wasCompressed, true);
  assert.strictEqual(r1.stats.places, 2);
  assert.strictEqual(r1.stats.transitions, 1);
  assert.strictEqual(r1.stats.params, 2);
  assert.strictEqual(r1.stats.metrics, 1);
  assert.ok(r1.mryCode.includes('type = "Deterministic"'), "Deterministic distribution missing");
  assert.ok(r1.mryCode.includes('stationarySimulation'), "Non-exponential model must use stationarySimulation");
  assert.ok(r1.mryCode.includes('setIntegerParameters("N_Init")'), "Integer parameter registration missing");
  assert.ok(r1.mryCode.includes("@mry-layout"), "@mry-layout coordinates missing");

  // AST 1:1 round-trip
  const ast1 = MryCore.parseMry(r1.mryCode);
  const g1 = MryCore.generateMry(ast1, { includeLayoutComment: true, ensureMainBlock: true });
  const ast2 = MryCore.parseMry(g1);
  const g2 = MryCore.generateMry(ast2, { includeLayoutComment: true, ensureMainBlock: true });
  assert.strictEqual(g1, g2, "Round-trip idempotence failed");
  console.log("[PASS] Synthetic Mercury 7.0 ZIP + Data Descriptor + XPath refs + AST 1:1");

  // Test 2: Re-obfuscated XML (simulates a different Mercury version rotating ALL obfuscated tags!)
  const reobfMap = {
    "ETxMy0IGUpk2glyvuaPz": "obfSpnList99",
    "abcde.hDGieznhZjSwv9C0Wu2I": "abcde.ObfAppSpn99",
    "jbFGuZwO3YVVN4TUFxMv": "obfPlaces99",
    "abcde.A2MdclfIIoMRhyjDBH22": "abcde.ObfPlace99",
    "LCIws3JWF5lWCjhafOk": "obfTrans99",
    "abcde.D0ykUwKwqzv341NC8ghj": "abcde.ObfTimed99",
    "abcde.DW9DPfrq2u1ZZdUfrvqA": "abcde.ObfArcIn99",
    "abcde.PZevL9oYvuu91svdaxo": "abcde.ObfArcOut99",
    "KuQjagj4MdTpQIi0Ohsd": "obfMetrics99",
    "abcde.EUvYgVl5kneaSPSsWHDb": "abcde.ObfMetric99",
    "Z0WbnSGepwFh9BHWDA0g": "obfParams99",
    "abcde.jUXk7RQuOGb3SdQtr4pr": "abcde.ObfParam99",
    "yWmtn6d2doiKX4QxaSdU": "obfFieldY99",
    "ZhtdCmZro6yfqW1YjvaY": "obfFieldZ99"
  };
  let reobfXml = SAMPLE_SPN_XML;
  for (const [k, v] of Object.entries(reobfMap)) {
    reobfXml = reobfXml.split(k).join(v);
  }
  const r2 = await MercuryXml.importMercuryXml(reobfXml, { mryCore: MryCore });
  assert.strictEqual(r2.ok, true, "Tier 2 re-obfuscated XML fallback failed: " + r2.error);
  assert.strictEqual(r2.stats.places, 2, "Tier 2 place count mismatch");
  assert.strictEqual(r2.stats.transitions, 1, "Tier 2 transition count mismatch");
  assert.strictEqual(r2.stats.params, 2, "Tier 2 param count mismatch");
  assert.strictEqual(r2.stats.metrics, 1, "Tier 2 metric count mismatch");
  const astReobf = MryCore.parseMry(r2.mryCode);
  assert.strictEqual(astReobf.transitions[0].inputs[0].place, "Idle");
  assert.strictEqual(astReobf.transitions[0].outputs[0].place, "Busy");
  console.log("[PASS] Tier 2 Structural Auto-Discovery on fully re-obfuscated XML");

  // Test 3: Optional real local Mercury XML files if present
  const localReal = [
    "e:\\Desktop\\projetos\\TCC\\orientacao_paulo\\CloudTurnstile_Overleaf_Dario_Paulo_Complete\\models\\TwoTurnstiles_Mercury_Project.xml",
    "E:\\Documents\\Mercury6.2-jre-windows-x64\\example-models\\SPN-MMK1-mercury-44.xml",
    "E:\\Documents\\Mercury6.2-jre-windows-x64\\example-models\\rbd-eucalyptus.xml"
  ];
  for (const p of localReal) {
    if (!fs.existsSync(p)) continue;
    const r = await MercuryXml.importMercuryXml(fs.readFileSync(p), { mryCore: MryCore });
    assert.strictEqual(r.ok, true, `Real XML failed (${p}): ${r.error}`);
    const a = MryCore.parseMry(r.mryCode);
    const x1 = MryCore.generateMry(a, { includeLayoutComment: true, ensureMainBlock: true });
    const x2 = MryCore.generateMry(MryCore.parseMry(x1), { includeLayoutComment: true, ensureMainBlock: true });
    assert.strictEqual(x1, x2, `Real XML round-trip mismatch (${p})`);
    console.log(`[PASS] Real XML (${p.split("\\").pop()}) -> ${JSON.stringify(r.stats)}`);
  }

  // Test 4: Bidirectional .mry -> .xml -> .mry export round-trip (SPN with IF/Guard/Inhibitor/Deterministic + RBD)
  const spnSrc = `
    mttf = 1000.0;
    mttr = 8.0;
    sw = 0.05;
    SPN StandbyRoundTrip {
      place Active( tokens = 1 );
      place Standby( tokens = 1 );
      place Failed;
      timedTransition Fail( inputs = [Active], outputs = [Failed], delay = mttf );
      timedTransition Repair( inputs = [Failed], outputs = [Active(" IF(#Active=0):(1)ELSE(0)"), Standby(" IF(#Active>0):(1)ELSE(0)")], delay = mttr, guardExpression = (#Failed > 0) );
      timedTransition Switch( inputs = [Standby], outputs = [Active], inhibitors = [Active], delay = ( type = "Deterministic", parameters = ( Value = sw ) ) );
      metric av = stationarySimulation( expression = "P{#Active>0}" );
    }
  `;
  const spnAst = MryCore.parseMry(spnSrc);
  const expSpnXml = MercuryXml.exportMercuryXml(spnAst);
  assert.ok(expSpnXml.includes("<com.local.entities.ProjectDesdac>"), "Exported SPN XML missing root");
  assert.ok(expSpnXml.includes('defined-in="abcde.HsEpPsQMaYq5MsDD3JIJ"'), "Exported SPN XML missing shadowed base defined-in");
  assert.ok(!/<abcde\.(DW9DPfrq2u1ZZdUfrvqA|PZevL9oYvuu91svdaxo|RwrQ57wjZqQaBWp0wIU)>[\s\S]*?<ZhtdCmZro6yfqW1YjvaY\/>[\s\S]*?<\/abcde\.\1>/.test(expSpnXml), "Empty arc points list causes JGraph IndexOutOfBoundsException in Mercury GUI");
  assert.ok(expSpnXml.includes("&lt;mxGraphModel&gt;"), "ET tab mxGraphModel missing for Mercury GUI");
  assert.ok(expSpnXml.includes("<ZhtdCmZro6yfqW1YjvaY>&lt;list/&gt;</ZhtdCmZro6yfqW1YjvaY>"), "CTMC/DTMC empty JGraph list missing for Mercury GUI");
  const reimpSpn = await MercuryXml.importMercuryXml(expSpnXml, { mryCore: MryCore });
  assert.strictEqual(reimpSpn.ok, true, "SPN export->import failed: " + reimpSpn.error);
  assert.strictEqual(reimpSpn.stats.places, 3);
  assert.strictEqual(reimpSpn.stats.transitions, 3);
  assert.strictEqual(reimpSpn.stats.params, 3);
  assert.strictEqual(reimpSpn.stats.metrics, 1);
  const reAst = MryCore.parseMry(reimpSpn.mryCode);
  assert.strictEqual(reAst.transitions.find((t) => t.name === "Fail").inputs[0].place, "Active");
  assert.strictEqual(reAst.transitions.find((t) => t.name === "Switch").inhibitors[0].place, "Active");
  assert.ok(reAst.transitions.find((t) => t.name === "Repair").guard.includes("#Failed"), "Guard lost on export->import");
  console.log("[PASS] Bidirectional SPN .mry -> .xml -> .mry round-trip (IF + Guard + Inhibitor + Deterministic)");

  const rbdSrc = `
    RBD RbdRoundTrip {
      block A( MTTF = 500, MTTR = 2 );
      block B( MTTF = 800, MTTR = 4 );
      block C( MTTF = 800, MTTR = 4 );
      parallel P1( B, C );
      series Sys( A, P1 );
      top Sys;
    }
  `;
  const rbdAst = MryCore.parseMry(rbdSrc);
  const expRbdXml = MercuryXml.exportMercuryXml(rbdAst);
  const reimpRbd = await MercuryXml.importMercuryXml(expRbdXml, { mryCore: MryCore });
  assert.strictEqual(reimpRbd.ok, true, "RBD export->import failed: " + reimpRbd.error);
  assert.strictEqual(reimpRbd.stats.blocks, 3);
  assert.strictEqual(reimpRbd.stats.groups, 2);
  console.log("[PASS] Bidirectional RBD .mry -> .xml -> .mry round-trip");

  console.log("ALL MERCURY XML TESTS PASSED!");
})().catch((err) => {
  console.error("TEST FAILED:", err);
  process.exit(1);
});
