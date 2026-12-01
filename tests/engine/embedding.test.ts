import { describe, expect, it } from "vitest";
import { analyzeTex } from "../../src/engine/embedding";

const draw =
  String.raw`\begin{luadraw}{}` + "\nx = 1\n" + String.raw`\end{luadraw}`;

function scan(...lines: string[]) {
  return analyzeTex(lines.join("\n"));
}

describe("TeX embedding", () => {
  it("maps UTF-16 offsets and uses standalone, matching end markers", () => {
    const prefix =
      String.raw`前😀 \begin{luadraw*}[ignored={[a,b]}]{name={x,{y,z}}}` +
      "\r\n";
    const lua =
      String.raw`x = "\end{luadraw*}"` + "\r\n" + String.raw`\end{luadraw}`;
    const text = prefix + lua + "\r\n  " + String.raw`\end{luadraw*}` + "\r\n";
    expect(analyzeTex(text)).toMatchObject([
      {
        starred: true,
        start: prefix.length,
        end: prefix.length + lua.length,
        closed: true,
      },
    ]);
  });

  it("ignores comments and the contents of opaque TeX environments", () => {
    const lines = [
      String.raw`% \usepackage[3d]{luadraw}`,
      String.raw`% \begin{luadraw}{}`,
      String.raw`\verb%\begin{luadraw}{}%`,
    ];
    for (const env of [
      "verbatim",
      "Verbatim",
      "lstlisting",
      "minted",
      "comment",
    ]) {
      lines.push(`\\begin{${env}}`, draw, `\\end{${env}}`);
    }
    lines.push(String.raw`\usepackage{luadraw}`, String.raw`\% ` + draw);
    expect(scan(...lines)).toMatchObject([
      { packageState: true, threeD: false },
    ]);
  });

  it("honors package defaults, preset keys, and the final explicit exec key", () => {
    const blocks = scan(
      String.raw`\PassOptionsToPackage{3d}{luadraw}`,
      String.raw`\usepackage[noexec,cachedir={working,[1,2]}]{luadraw}`,
      draw,
      String.raw`\begin{luadraw*}{}`,
      String.raw`\end{luadraw*}`,
      String.raw`\presetkeys{luaDraw}{}{exec}`,
      draw,
      String.raw`\begin{luadraw}{exec,name={a,b},% exec=true`,
      String.raw`exec={false}}`,
      String.raw`\end{luadraw}`,
      String.raw`\begin{luadraw}{exec=false,exec=\value,exec}`,
      String.raw`\end{luadraw}`,
    );
    expect(
      blocks.map(({ exec, packageState, threeD }) => [
        exec,
        packageState,
        threeD,
      ]),
    ).toEqual([
      [false, true, true],
      ["unknown", true, true],
      [true, true, true],
      [false, true, true],
      [true, true, true],
    ]);
  });

  it("keeps package status local to the source position and merges conditional branches", () => {
    expect(
      scan(
        draw,
        String.raw`\ifnum\year>2000`,
        String.raw`\RequirePackage[3d]{luadraw}`,
        draw,
        String.raw`\else`,
        String.raw`\RequirePackage{luadraw}`,
        String.raw`\fi`,
        draw,
      ),
    ).toMatchObject([
      { packageState: "unknown", threeD: "unknown" },
      { packageState: true, threeD: true, exec: "unknown" },
      { packageState: true, threeD: "unknown", exec: true },
    ]);
    expect(
      scan(String.raw`\usepackage[\settings]{luadraw}`, draw),
    ).toMatchObject([
      { packageState: true, threeD: "unknown", exec: "unknown" },
    ]);
  });

  it("marks only fresh external writes and never scans the contents of a LuaDraw block", () => {
    expect(
      scan(
        String.raw`\usepackage{luadraw}`,
        String.raw`\newcommand{\inject}{\directlua{a = 2}}`,
        String.raw`\begin{luadraw}{}`,
        String.raw`-- \directlua{x = 2}; \usepackage[3d]{luadraw}`,
        String.raw`\end{luadraw}`,
        String.raw`\inject`,
        draw,
        draw,
        String.raw`\directlua 0 {a = 3}`,
        draw,
        String.raw`\begin{luacode*}`,
        draw,
        String.raw`\end{luacode*}`,
        draw,
        String.raw`\input{chapter.tex}`,
        draw,
      ).map(({ externalWrites, threeD }) => [externalWrites, threeD]),
    ).toEqual([
      [false, false],
      [true, false],
      [false, false],
      [true, false],
      [true, false],
      [true, false],
    ]);
  });

  it("retains the body through EOF when an end marker is missing", () => {
    const header = String.raw`\begin{luadraw}{}` + "\n";
    const text = header + "local g = ";
    expect(analyzeTex(text)).toMatchObject([
      { closed: false, start: header.length, end: text.length },
    ]);
  });
});
