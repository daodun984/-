const fs=require("node:fs");
const path=require("node:path");
const read=name=>fs.readFileSync(path.join(__dirname,name),"utf8");
const html=read("index.html").replace('<link rel="stylesheet" href="style.css">',()=>'<style>'+read("style.css")+'</style>')
  .replace('<script defer src="app.js"></script>',"")
  .replace('</html>',()=>'<script>window.profileData='+JSON.stringify(JSON.parse(read("devices.json"))).replaceAll("<","\\u003c")+';</script>\n<script>'+read("app.js")+'</script>\n</html>');
fs.writeFileSync(path.resolve(__dirname,"../../bt_web.html"),html);
