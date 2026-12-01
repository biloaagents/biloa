// One process per LP directory: an lp.pid file, made whole in one step and removed on exit.
import { closeSync, fsyncSync, linkSync, openSync, readFileSync, renameSync, unlinkSync, writeSync } from "node:fs";

const read = (file: string) => {
  try {
    return readFileSync(file, "utf8").trim();
  } catch {
    return "";
  }
};

/** The boot and the start time of `pid` where /proc shows them (Linux), else empty. */
function identity(pid: number): string {
  const stat = read(`/proc/${pid}/stat`);
  const boot = read("/proc/sys/kernel/random/boot_id");
  // Field 22 of stat, counted after the command name, which may hold spaces.
  const start = stat.slice(stat.lastIndexOf(")") + 2).split(" ")[19] ?? "";
  return boot && start ? `${boot} ${start}` : "";
}

/**
 * True when the process that wrote `record` ("pid boot start") still runs. Where /proc shows the
 * boot and start time, a pid reused after a crash or a reboot is told apart; elsewhere any live
 * pid counts, as a wrong "taken" only asks the operator to delete lp.pid.
 */
function live(record: string): boolean {
  const [p, boot, start] = record.split(" ");
  const pid = Number(p);
  if (!Number.isInteger(pid) || pid <= 0 || pid === process.pid) return false;
  // Written before the last boot: gone, whatever runs under that pid now (readable without seeing it).
  const bootNow = read("/proc/sys/kernel/random/boot_id");
  if (boot && bootNow && boot !== bootNow) return false;
  try {
    process.kill(pid, 0);
  } catch (e) {
    if ((e as { code?: string }).code !== "EPERM") return false;
  }
  const now = identity(pid);
  return !now || !start || `${boot} ${start}` === now;
}

/** The pid of another live process holding `dir`, or 0. */
export function holderOf(dir: string): number {
  const record = read(`${dir}/lp.pid`);
  return live(record) ? Number(record.split(" ")[0]) : 0;
}

const held = new Set<string>();

/** Holds `dir` for this process until it exits; throws when another live process holds it. */
export function holdDir(dir: string): void {
  const file = `${dir}/lp.pid`;
  if (held.has(file)) return;
  const mine = `${file}.${process.pid}`;
  const fd = openSync(mine, "w", 0o600);
  writeSync(fd, `${[process.pid, identity(process.pid)].filter(Boolean).join(" ")}\n`);
  fsyncSync(fd);
  closeSync(fd);
  try {
    for (let i = 0; i < 3; i++) {
      try {
        // A link never replaces a file, and the file it makes already holds the pid.
        linkSync(mine, file);
        held.add(file);
        process.on("exit", () => {
          if (read(file).split(" ")[0] === String(process.pid)) unlinkSync(file);
        });
        return;
      } catch (e) {
        if ((e as { code?: string }).code !== "EEXIST") throw e;
      }
      const stale = read(file);
      if (live(stale)) throw new Error(`process ${stale.split(" ")[0]} is using ${dir}; stop it first (if no LP runs there, delete ${file})`);
      // Stale: moved aside, and put back if another process replaced it in between.
      const aside = `${file}.stale.${process.pid}`;
      try {
        renameSync(file, aside);
      } catch {
        continue;
      }
      if (read(aside) !== stale) {
        try {
          linkSync(aside, file);
        } catch {
          // a third process holds it now; the next round reads it
        }
      }
      unlinkSync(aside);
    }
    throw new Error(`could not hold ${dir}; try again`);
  } finally {
    unlinkSync(mine);
  }
}
