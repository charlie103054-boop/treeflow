local fs = require("@lune/fs")
local serde = require("@lune/serde")
local luau = require("@lune/luau")
local errors = {}
for _, s in serde.decode("json", fs.readFile("input.json")) do
    local ok, msg = pcall(luau.compile, s.source)
    if not ok then
        msg = tostring(msg)
        table.insert(errors, {file=s.file, line=tonumber(msg:match(":(%d+)") or msg:match("line (%d+)")) or 0, message=msg})
    end
end
fs.writeFile("errors.json", #errors == 0 and "[]" or serde.encode("json", errors))
