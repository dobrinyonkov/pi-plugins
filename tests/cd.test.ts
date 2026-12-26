import { afterEach, describe, expect, test } from "bun:test"
import { mkdtemp, mkdir, rm, symlink } from "node:fs/promises"
import { tmpdir } from "node:os"
import { join } from "node:path"
import {
	DEFAULT_EXCLUDE,
	expandHome,
	rankDirectories,
	relativeToRoot,
	resolveCdConfig,
	scanDirectories,
	shortenHome,
} from "../extensions/cd/dirs"

const tempDirs: string[] = []
const makeTemp = async () => {
	const dir = await mkdtemp(join(tmpdir(), "pi-cd-test-"))
	tempDirs.push(dir)
	return dir
}

afterEach(async () => {
	for (const dir of tempDirs.splice(0)) {
		await rm(dir, { recursive: true, force: true })
	}
})

describe("config", () => {
	test("defaults to home with two nesting levels", () => {
		const config = resolveCdConfig(undefined, "/home/me")
		expect(config.root).toBe("/home/me")
		expect(config.levels).toBe(2)
		expect(config.includeHidden).toBe(false)
		expect(config.exclude).toEqual(DEFAULT_EXCLUDE)
	})

	test("supports root, levels/depth, hidden dirs, and custom excludes", () => {
		expect(resolveCdConfig({ root: "~/src", levels: 4 }, "/home/me")).toMatchObject({
			root: "/home/me/src",
			levels: 4,
		})
		expect(resolveCdConfig({ root: "/tmp", depth: 1, includeHidden: true, exclude: [] }, "/home/me")).toEqual({
			root: "/tmp",
			levels: 1,
			includeHidden: true,
			exclude: [],
		})
		expect(resolveCdConfig({ levels: 99 }, "/home/me").levels).toBe(10)
		expect(resolveCdConfig({ levels: -3 }, "/home/me").levels).toBe(0)
	})

	test("path helpers expand and shorten home", () => {
		expect(expandHome("~", "/home/me")).toBe("/home/me")
		expect(expandHome("~/work", "/home/me")).toBe("/home/me/work")
		expect(expandHome("/tmp/work", "/home/me")).toBe("/tmp/work")
		expect(shortenHome("/home/me", "/home/me")).toBe("~")
		expect(shortenHome("/home/me/work/app", "/home/me")).toBe("~/work/app")
		expect(shortenHome("/other/work", "/home/me")).toBe("/other/work")
		expect(relativeToRoot("/home/me", "/home/me/work/app")).toBe("work/app")
		expect(relativeToRoot("/home/me", "/home/me")).toBe("")
	})
})

describe("scanDirectories", () => {
	test("respects nesting levels, hidden dirs, excludes, and skips symlinks", async () => {
		const root = await makeTemp()
		await mkdir(join(root, "alpha", "one", "too-deep"), { recursive: true })
		await mkdir(join(root, "alpha", "node_modules", "pkg"), { recursive: true })
		await mkdir(join(root, ".hidden", "inside"), { recursive: true })
		await mkdir(join(root, "beta"), { recursive: true })
		await symlink(join(root, "alpha"), join(root, "link-to-alpha"))

		const twoLevels = await scanDirectories({
			root,
			levels: 2,
			includeHidden: false,
			exclude: ["node_modules"],
		})
		expect(twoLevels).toContain(root)
		expect(twoLevels).toContain(join(root, "alpha"))
		expect(twoLevels).toContain(join(root, "alpha", "one"))
		expect(twoLevels).toContain(join(root, "beta"))
		expect(twoLevels).not.toContain(join(root, "alpha", "one", "too-deep"))
		expect(twoLevels).not.toContain(join(root, "alpha", "node_modules"))
		expect(twoLevels).not.toContain(join(root, ".hidden"))
		expect(twoLevels).not.toContain(join(root, "link-to-alpha"))

		const zeroLevels = await scanDirectories({
			root,
			levels: 0,
			includeHidden: false,
			exclude: [],
		})
		expect(zeroLevels).toEqual([root])

		const withHidden = await scanDirectories({
			root,
			levels: 1,
			includeHidden: true,
			exclude: [],
		})
		expect(withHidden).toContain(join(root, ".hidden"))
	})
})

describe("rankDirectories", () => {
	test("no query lists shallower directories first", () => {
		const root = "/home/me"
		const dirs = ["/home/me/work/app", "/home/me", "/home/me/work", "/home/me/alpha"]
		expect(rankDirectories(dirs, "", root)).toEqual([
			"/home/me",
			"/home/me/alpha",
			"/home/me/work",
			"/home/me/work/app",
		])
	})

	test("filters by path segments and fuzzy matching with all tokens required", () => {
		const root = "/home/me"
		const dirs = [
			"/home/me",
			"/home/me/projects/billing-web",
			"/home/me/projects/design-system",
			"/home/me/notes/api",
			"/home/me/archive/old-projects",
		]

		expect(rankDirectories(dirs, "billing", root)[0]).toBe("/home/me/projects/billing-web")
		expect(rankDirectories(dirs, "design", root)).toEqual(["/home/me/projects/design-system"])
		expect(rankDirectories(dirs, "projects design", root)).toEqual(["/home/me/projects/design-system"])
		expect(rankDirectories(dirs, "blw", root)[0]).toBe("/home/me/projects/billing-web")
		expect(rankDirectories(dirs, "not-there", root)).toEqual([])
	})
})
