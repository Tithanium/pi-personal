const Database=require('better-sqlite3');
const db=new Database(process.env.USERPROFILE+'/.pi/rag/rag.db',{readonly:true});
try{
 const rows=db.prepare("select name, sum(pgsize) s, count(*) n from dbstat group by name order by s desc limit 12").all();
 console.log(JSON.stringify(rows,null,1));
}catch(e){console.log('dbstat ERR',e.message)}
console.log('page_count',(db.pragma('page_count',{simple:true})), 'freelist',(db.pragma('freelist_count',{simple:true})),'pagesize',(db.pragma('page_size',{simple:true})));
db.close();
