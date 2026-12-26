local fs = require("@lune/fs")
local serde = require("@lune/serde")
local rb = require("@lune/roblox")
local game = rb.deserializePlace(fs.readFile("base.rbxl"))
local scripts, duplicates, objects = {}, {}, {}
local total = 0
local function walk(parent, path, ambiguous)
    local children, counts = parent:GetChildren(), {}
    for _, child in children do
        counts[child.Name] = (counts[child.Name] or 0) + 1
    end
    for _, child in children do
        local p = table.clone(path)
        table.insert(p, child.Name)
        local dup = ambiguous or counts[child.Name] > 1
        local row = {path=p, className=child.ClassName}
        if child:IsA("LuaSourceContainer") then
            if dup then table.insert(duplicates, p) end
            row.source = child.Source
            row.hasChildren = #child:GetChildren() > 0
            table.insert(scripts, row)
        else
            total += 1
            if total <= 5000 then table.insert(objects, row) end
        end
        walk(child, p, dup)
    end
end
walk(game, {}, false)
fs.writeFile("scripts.json", serde.encode("json", {scripts=scripts, duplicates=duplicates}))
fs.writeFile("structure.json", serde.encode("json", {total=total, objects=objects}))
fs.writeFile("roundtrip.rbxl", rb.serializePlace(game))
