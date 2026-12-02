import { ImageResponse } from "next/og";
import { LogoMark } from "../../components/logo";

export const dynamic = "force-static";

export function GET() {
  return new ImageResponse(
    <div
      style={{
        width: "100%",
        height: "100%",
        display: "flex",
        alignItems: "center",
        justifyContent: "center",
        gap: 30,
        backgroundColor: "#050505",
        color: "#ededed",
        fontSize: 120,
        fontWeight: 600,
      }}
    >
      <LogoMark size={128} />
      NiceEval
    </div>,
    { width: 1200, height: 630 },
  );
}
