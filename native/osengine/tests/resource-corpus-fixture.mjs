import { mkdir, writeFile } from "node:fs/promises";
import { join } from "node:path";

// Structural corpus only. The controlled rows and PNG header are not trading or rendering evidence.
export async function createResourceFixture(assets) {
  await mkdir(join(assets, "Wiki"));
  await mkdir(join(assets, "Images", "InstructionPosts"), { recursive: true });
  const png = Buffer.alloc(24);
  Buffer.from("89504E470D0A1A0A", "hex").copy(png);
  png.write("IHDR", 12);
  await writeFile(join(assets, "Images", "InstructionPosts", "GreenPostCollection.png"), png);
  for (const [file, connector] of [
    ["alor", "Alor"],
    ["moex_iss", "MoexDataServer"],
    ["qscalp", "QscalpMarketDepth"],
    ["tinvest", "TInvest"],
  ]) {
    const fence = String.fromCharCode(96).repeat(3);
    const refs = [
      fence + "json",
      JSON.stringify({ connector, collectedAt: "2026-01-01", source: "server_instance_get_securities" }),
      fence,
      fence + "jsonl",
      '{"fixture":true}',
      fence,
    ].join("\n");
    await writeFile(join(assets, "Wiki", file + "_securities.md"), refs);
  }
}
