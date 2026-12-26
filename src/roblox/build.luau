local fs = require("@lune/fs")
local rb = require("@lune/roblox")
local input = require("@lune/serde").decode("json", fs.readFile("input.json"))
local bytes = fs.readFile("base.rbxl")
local game, expected = rb.deserializePlace(bytes), rb.deserializePlace(bytes)
local added = {}
local function resolve(root, path, class)
    local node = root
    for i, name in path do
        local child = node:FindFirstChild(name)
        if not child then
            assert(class, name)
            child = rb.Instance.new(i == #path and class or "Folder")
            child.Name = name
            child.Parent = node
            table.insert(added, {table.unpack(path, 1, i)})
        end
        node = child
    end
    return node
end
for _, s in input.remove do
    for _, root in {game, expected} do
        local node = resolve(root, s.path)
        assert(node.ClassName == s.className and #node:GetChildren() == 0, "不可刪除帶子物件的腳本 " .. node.Name)
        node:Destroy()
    end
end
table.sort(input.set, function(a,b) return #a.path < #b.path end)
for _, s in input.set do
    local node = resolve(game, s.path, s.className)
    assert(node.ClassName == s.className, "類別衝突 " .. node.Name)
    node.Source = s.source
end
local function stripped(root)
    for _, node in root:GetDescendants() do
        if node:IsA("LuaSourceContainer") then node.Source = "" end
    end
    return rb.serializePlace(root)
end
fs.writeFile("out.rbxl", rb.serializePlace(game))
local ok, err = pcall(function()
    local actual = rb.deserializePlace(fs.readFile("out.rbxl"))
    for _, s in input.set do
        local node = resolve(actual, s.path)
        assert(node.ClassName == s.className and node.Source == s.source, node.Name)
    end
    for i = #added, 1, -1 do resolve(actual, added[i]):Destroy() end
    assert(stripped(actual) == stripped(expected), "場景完整性驗證失敗")
end)
if not ok then
    fs.removeFile("out.rbxl")
    error(err)
end
