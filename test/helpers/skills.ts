// Skills on the host for Pi to load: a home dir whose `~/.agents/skills` holds them (pass it as Seam 1's HOME).
import { mkdirSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { tempDir } from "./temp.ts";

/** Writes skill `name` (SKILL.md plus a script) into `dir`; returns its directory. */
export function writeSkill(dir: string, name: string): string {
	const skillDir = join(dir, name);
	mkdirSync(join(skillDir, "scripts"), { recursive: true });
	writeFileSync(join(skillDir, "SKILL.md"), `---\nname: ${name}\ndescription: The ${name} skill.\n---\n\n# ${name}\n`);
	writeFileSync(join(skillDir, "scripts", "run.sh"), `echo ran ${name}\n`);
	return skillDir;
}

/** A home dir with an empty `~/.agents/skills`; with HOME pointing at it, the user's real skills stay out. */
export function skillsHome() {
	const home = tempDir("home");
	const skills = join(home, ".agents", "skills");
	mkdirSync(skills, { recursive: true });
	return { home, skills };
}
