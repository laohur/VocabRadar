import zlib from "node:zlib"; import fs from "node:fs";
const t=zlib.gunzipSync(fs.readFileSync("D:/code/河狸记词/data/hf-upload/VocabPhoneticMap/data/de.tsv.gz")).toString("utf8").split("\n").filter(Boolean);
const rights=new Map();
for(const l of t){const c=l.split("\t"); if(!c[1].includes("/")) continue; for(const part of c[1].split(",")){ const m=part.split("/"); if(m.length>1){const r=m.slice(1).join("/"); rights.set(r,(rights.get(r)||0)+1);} }}
console.log([...rights].sort((a,b)=>b[1]-a[1]).slice(0,20));
