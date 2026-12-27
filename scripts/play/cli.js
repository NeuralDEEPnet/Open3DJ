// The playground's command line: a short typed command becomes an Open3DJ script, with no AI
// and no key. The script is the only state, so it can be read and edited at any point.
const MARK = "// open3dj command line";

// Sizes are full sizes in mm; round things are given by diameter and stand on Z = 0.
const SHAPES = {
  box: ["W D H", (w, d, h) => `box(${w}, ${d}, ${h})`],
  cylinder: ["D H", (d, h) => `cylinder(${h}, ${d / 2})`],
  cone: ["D1 D2 H", (a, b, h) => `cylinder(${h}, ${a / 2}, ${b / 2})`],
  sphere: ["D", (d) => `sphere(${d / 2}).translateZ(${d / 2})`],
  torus: ["D T", (d, t) => `torus(${d / 2}, ${t / 2}).translateZ(${t / 2})`],
  tube: ["OD ID H", (o, i, h) => `cylinder(${h}, ${o / 2}).subtract(cylinder(${h}, ${i / 2}))`],
};

export const HELP = [
  ...Object.entries(SHAPES).map(([name, [args]]) => `${name} ${args}`),
  "add <shape> [at X Y Z]",
  "cut <shape> [at X Y Z]",
  "hole D [at X Y]",
  "fillet R, chamfer S, shell T",
  "move X Y Z, undo",
  "or any Open3DJ shape, such as ngon(6, 10).extrude(5)",
].join("\n");

const NUMBER = /^-?(\d+\.?\d*|\.\d+)$/;

/** "40x20x5" and "40, 20, 5" read the same as "40 20 5". */
const words = (text) => text.replace(/(\d)\s*[x×*]\s*(?=-?[\d.])/g, "$1 ").split(/[\s,]+/).filter(Boolean);

function numbers(list, count, usage, positive = true) {
  if (list.length !== count || !list.every((w) => NUMBER.test(w) && (!positive || Number(w) > 0))) throw new Error(`Type: ${usage}`);
  return list.map(Number);
}

/** A shape word with its sizes, or a DSL expression, with an optional "at X Y Z". */
function shape(text) {
  const [body, at, ...more] = text.split(/\s+at\s+/);
  const move = at === undefined ? "" : `.translate(${numbers(words(at), 3, "at X Y Z", false).join(", ")})`;
  if (more.length) throw new Error("Use at only once.");
  if (/^[A-Za-z_][\w.]*\(/.test(body)) return `(${body.replace(/;+$/, "")})${move}`;
  const [name, ...rest] = words(body);
  if (!Object.hasOwn(SHAPES, name ?? "")) throw new Error("Unknown command. Type help to see them all.");
  const [usage, make] = SHAPES[name];
  return make(...numbers(rest, usage.split(" ").length, `${name} ${usage}`)) + move;
}

function change(verb, rest) {
  if (verb === "add") return `part.add(${shape(rest)})`;
  if (verb === "cut") return `part.subtract(${shape(rest)})`;
  if (verb === "hole") {
    const [size, at] = rest.split(/\s+at\s+/);
    const [d] = numbers(words(size), 1, "hole D [at X Y]");
    const [x, y] = at === undefined ? [0, 0] : numbers(words(at), 2, "hole D at X Y", false);
    return `part.subtract(cylinder(2000, ${d / 2}).translate(${x}, ${y}, -1000))`;
  }
  if (verb === "fillet" || verb === "chamfer") return `${verb}(part, ${numbers(words(rest), 1, `${verb} R`)[0]})`;
  if (verb === "shell") return `part.shell(${numbers(words(rest), 1, "shell T")[0]})`;
  return `part.translate(${numbers(words(rest), 3, "move X Y Z", false).join(", ")})`;
}

/** Apply one typed line to the script. Returns {script} to build, or {message} to show. */
export function command(line, script) {
  const text = line.trim();
  const [, verb = "", rest = ""] = /^(\S*)\s*(.*)$/.exec(text) ?? [];
  const ours = script.startsWith(MARK);
  const lines = script.trimEnd().split("\n");
  try {
    if (verb === "help" || verb === "") return { message: HELP };
    if (verb === "undo") {
      // The mark, the first shape and the return are never removed.
      if (!ours || lines.length <= 3) return { message: "Nothing to undo." };
      lines.splice(-2, 1);
      return { script: `${lines.join("\n")}\n` };
    }
    const note = `// ${text.replace(/\s+/g, " ")}`;
    if (["add", "cut", "hole", "fillet", "chamfer", "shell", "move"].includes(verb)) {
      if (!ours) return { message: "Start with a shape, such as box 40 20 5." };
      lines.splice(-1, 0, `part = ${change(verb, rest)}; ${note}`);
      return { script: `${lines.join("\n")}\n` };
    }
    return { script: `${MARK}\nlet part = ${shape(text)}; ${note}\nreturn part;\n` };
  } catch (e) {
    return { message: e.message };
  }
}

/** The line a link may run (?cmd=). Only a named shape with sizes, never an expression. */
export function linked(query) {
  const text = (query ?? "").trim();
  return /^(box|cylinder|cone|sphere|torus|tube)(?:[ x]+[\d.]+)+$/.test(text) ? text : "";
}
