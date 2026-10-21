const Database=require('better-sqlite3');
const db=new Database(process.env.USERPROFILE+'/.pi/rag/rag.db',{readonly:true});
const q=(s)=>{try{return JSON.stringify(db.prepare(s).get())}catch(e){return 'ERR '+e.message}};
console.log('files',q('select count(*) c from files'));
console.log('chunks',q('select count(*) c, sum(length(chunk_content)) bytes, sum(tokens) tok from chunks'));
console.log('vec',q('select count(*) c from chunks_vec'));
console.log('last_build',q("select value from metadata where key='last_build'"));
console.log('embedded0',q('select count(*) c from files where embedded=0'));
try{console.log('byExt',JSON.stringify(db.prepare("select substr(path, length(path)-3) e, count(*) c from files group by e order by c desc limit 10").all()))}catch(e){console.log('byExt ERR',e.message)}
try{console.log('biggest',JSON.stringify(db.prepare("select file_path, length(chunk_content) l from chunks order by l desc limit 3").all()))}catch(e){}
db.close();
