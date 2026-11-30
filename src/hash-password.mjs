#!/usr/bin/env node
// 從標準輸入讀密碼，印出管理頁用的 scrypt 雜湊（填進 config 的 admin.passwordHash）。
import { hashPassword } from './admin.mjs';

let input = '';
process.stdin.setEncoding('utf8');
for await (const c of process.stdin) input += c;
const pw = input.replace(/\r?\n$/, '');
if (!pw) { console.error('請從標準輸入給密碼'); process.exit(1); }
console.log(await hashPassword(pw));
