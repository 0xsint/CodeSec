'use strict';
const test = require('node:test');
const assert = require('node:assert');
const { lint, languageOf, godotVersion } = require('../lint');

const show = (list) => list.map((p) => `${p.line + 1}:${p.severity}:${p.message}`);
const clean = (file, src, ctx) => assert.deepStrictEqual(show(lint(src, file, ctx)), [], file);
const bad = (file, src, line, re, ctx) => {
  const list = lint(src, file, ctx);
  assert.ok(list.some((p) => p.line + 1 === line && re.test(p.message)), `${file}: ${JSON.stringify(show(list))}`);
};

test('GDScript: valid Godot 4 code is clean', () => clean('player.gd', `@tool
extends CharacterBody2D
class_name Player
## Docs: it's fine
@export var speed: float = 10.0
@onready var sprite := $Sprite2D
var hp: int = 3:
	set(value):
		hp = max(value, 0)
	get:
		return hp
enum State { IDLE,
	RUN }
const TABLE = {
	"a": 1,
	"b": [1, 2],
}

@abstract
func todo()

static func make(a: int, b := 2) -> Player:
	return null

func _ready() -> void:
	"""docstring: if x"""
	for i: int in range(3):
		print(i)
	if speed > 1 and \\
			hp == 3: print("x: %s" % hp)
	elif hp != 2:
		pass
	else:
		await get_tree().create_timer(1.0).timeout
	match hp:
		1, 2:
			pass
		_:
			pass
	get_tree().timeout.connect(func():
		print("later")
	)
	var f = func(x): return x + 1
	f.call(2)
`, { godot: 4 }));

test('GDScript: mistakes are found on their line', () => {
  bad('a.gd', 'func f()\n\tpass\n', 1, /Expected ":"/);
  assert.strictEqual(lint('func f()\n\tpass\n', 'a.gd').length, 1);
  bad('a.gd', 'func f():\npass\n', 1, /indented block/);
  bad('a.gd', 'func f():\n\tpass\n\t\tpass\n', 3, /Unexpected indentation/);
  bad('a.gd', 'func f():\n\tpass\n    pass\n', 3, /uses tabs/);
  bad('a.gd', 'func f():\n\tif x = 1:\n\t\tpass\n', 2, /==/);
  bad('a.gd', 'func f():\n\tprint("a"\n', 2, /never closed/);
  bad('a.gd', 'func f():\n\tvar unused = 1\n', 2, /never used/);
  bad('a.gd', 'func f():\n\treturn 1\n\tprint(1)\n', 3, /never reached/);
  bad('a.gd', 'func f():\n\tpass\nfunc f():\n\tpass\n', 3, /already defined/);
  bad('a.gd', 'onready var a = 1\n', 1, /@onready/, { godot: 4 });
  bad('a.gd', '@onready var a = 1\n', 1, /Godot 3/, { godot: 3 });
  clean('a.gd', 'onready var a = 1\n');
  assert.strictEqual(godotVersion('config_version=5\n'), 4);
});

test('Lua: plain Lua and the dialects of games parse; mistakes are found', () => {
  clean('main.lua', '#!/usr/bin/lua\nlocal x <const> = 5 // 2\ngoto done\n::done::\nprint(x, [[ it\'s ]])\nfunction love.load() player = { a = 1 } end\n');
  clean('gmod.lua', '-- hook\n/* c */\nfor k, v in pairs(t) do\n  if !v || v != 1 && true then continue end\n  print("a != b", k)\nend // end\n');
  clean('pico.lua', 'function _update()\n x+=1\nend\n');
  clean('roblox.lua', '--!strict\nlocal x: number = 1\nlocal s = `hi {x}`\nprint(if x then s else nil)\n');
  bad('a.lua', 'function f()\n  print(1)\n', 2, /'?end'? expected/);
  bad('b.lua', 'local a = 1\nif a then\nprint(a\nend\n', 4, /expected/);
  bad('c.lua', 'local a = 1\nlocal b = 2\nprint(b)\n', 1, /"a" is never used/);
  bad('d.lua', 'return { x = 1, x = 2 }\n', 1, /set twice/);
  bad('e.luau', 'local x: number = (1\n', 1, /never closed/);
  clean('eso.lua', 'return "\\N \\("\n'); // Lua 5.1 allows any escape
  clean('f.lua', 'local a = 1\nlocal function g(p) return a end\nreturn { a = g }\n');
});

test('JavaScript, TypeScript, JSON and YAML', () => {
  clean('a.js', '#!/usr/bin/env node\nconst r = /["\'({]/;\nreturn await1;\n');
  clean('a.mjs', 'import a from "a";\nexport default await a;\n');
  clean('a.jsx', 'export const A = () => <b>{"it\'s"}</b>;\n');
  bad('a.js', 'const a = 1;\nconst b = ;\n', 2, /Unexpected token/);
  clean('a.ts', 'enum A { B }\nnamespace N { export const x: number = 1 }\n');
  bad('a.ts', 'let a = 1;\nfunction f() {\n  let b: number = ;\n}\n', 3, /Expression expected/);
  clean('tsconfig.json', '{ // hi\n "a": "http://x", /* b */ "c": [1,],\n}');
  bad('data.json', '{\n "a": 1,\n}\n', 3, /./);
  bad('data.json', '{\n "a": 1\n', 2, /./);
  bad('a.yml', 'a:\n\tb: 1\n', 2, /tabs/);
  clean('a.yml', 'a: |\n\ttext\n');
});

test('other languages: strings, comments and preprocessor branches do not confuse the bracket check', () => {
  clean('a.cpp', '#define OPEN {\n#if 0\ndon\'t }\n#endif\n#ifdef A\nint f() {\n#else\nint f(int x) {\n#endif\n auto s = R"x(")})x"; char c = \'"\'; int n = 1\'000; return n; }\n');
  clean('b.c', '#define A 1 /* set only {\r\n   for (tests */\r\nchar *s = "a \\\r\n b";\r\n');
  clean('a.d.ts', 'export const a, b;\n');
  clean('a.cs', '#region it\'s\nclass A { string a = $"x {b["k"]} {{"; string c = @"c:\\"; string d = "\\""; char e = \'{\'; string f = """ " { """; }\n#endregion\n');
  clean('a.rs', "fn f<'a>(x: &'a str) -> char { let _s = r#\"\"{\"#; /* a /* b */ } */ '{' }\n");
  clean('a.kt', 'fun f() = "${m["a"]} {" + """ " { """\n');
  clean('a.swift', 'let a = "\\(m["a"]!) {"\nlet b = #"a"{"#\n');
  clean('a.dart', "var a = '${m['x']} {'; var b = r'\\';\n");
  clean('a.go', 'package a\nvar s = `"{`\nvar r = \'{\'\n');
  clean('a.php', "<p>it's {</p>\n<?php\n#[Attr]\n$a = <<<EOT\n { it's\n EOT;\n// don't ?>\n<b>'</b><?= $x[\"a{$b[\"c\"]}\"] ?>\n");
  clean('a.css', 'a { background: url(data:x;\'\\") } /* { */\n');
  clean('a.shader', 'Shader "A" { SubShader { Pass { CGPROGRAM\n#pragma x\n// don\'t\nENDCG } } }\n');
  clean('a.gml', '#region it\'s\nvar a = $"x {b} "; var c = @"\\"; var d = #FF00AA;\n#endregion\n');
  clean('a.sqf', 'hint "say ""hi"" {"; x = \'{\';\n');
  clean('a.hx', 'var r = ~/["{]/g; var s = \'${a["b"]}\';\n');
  clean('a.nut', 'local a = @"\\"; # it\'s\n');
  bad('a.cs', 'class A {\n void F() {\n }\n', 1, /never closed/);
  bad('a.java', 'class A {\n int a[] = {1, 2);\n}\n', 2, /still open/);
  bad('a.hlsl', 'float4 f() {\n return 1; }\n}\n', 3, /nothing is open/);
  bad('a.rs', 'fn f() {\n /* x\n}\n', 2, /comment is never closed/);
  bad('a.go', 'package a\nvar s = "abc\n', 2, /string is never closed/);
  bad('a.py', '<<<<<<< HEAD\na\n=======\nb\n>>>>>>> x\n', 1, /merge conflict/);
});

test('Papyrus blocks', () => {
  clean('a.psc', 'Scriptname A extends Quest\n{ if doc }\nint Property X Auto\nint Function G() native\nEvent OnInit()\n if x ; if\n  y()\n elseif z\n endif\nEndEvent\n');
  bad('a.psc', 'Function F()\n If x\nEndFunction\n', 3, /still open/);
});

test('files in no known language are left alone', () => { assert.strictEqual(languageOf('a.txt'), null); clean('a.txt', '{{{'); });
