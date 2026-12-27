---
title: Open3DJ MCP
emoji: 📐
colorFrom: gray
colorTo: blue
sdk: docker
app_port: 7860
license: mit
short_description: Parametric CAD for AI agents over MCP
---

# Open3DJ MCP server

[Open3DJ](https://github.com/NeuralDEEPnet/Open3DJ) is parametric CAD for AI agents. This
Space serves its five MCP tools (run, inspect, render, export, docs) over streamable HTTP.

Open the Space page to get a private address, then:

```
claude mcp add --transport http open3dj https://neuraldeepnet-open3dj-mcp.hf.space/w/YOUR-KEY/mcp
```

YOUR-KEY is any random text of 22 to 64 letters, digits, `-` or `_`. Anyone who has your
address can see your designs. They are deleted after 30 minutes of no use and whenever the
server restarts. Do not put anything confidential here.

Export results include a download link for each file.

## Limits

| Limit | Value |
|---|---|
| Request size | 256 KB |
| Workspace size | 25 MB |
| Workspaces at once | 100 |
| Tool requests at once | 8 |
| Time for one job | 60 seconds |

## For maintainers

The source is `scripts/space/` in the repository. The Space holds a copy of `Dockerfile` and
`README.md`; to update the server, change `REF` in the Dockerfile. Scripts run in the
QuickJS sandbox, but there is no OS sandbox: the container is the boundary. Never give this
Space a secret or attach storage to it.
