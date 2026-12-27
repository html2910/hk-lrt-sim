# 資料來源 / Data sources

| 檔案 | 來源 |
|---|---|
| `city/`（真樓同行人天橋） | 香港特別行政區政府地政總署「三維可視化地圖」獨立模型 |
| `ground/`（航拍地面） | 同上，地形模型 |
| `terrain_heightmap.bin` | 地政總署「數碼地形模型」5 米網格，沿綫部分用上述地形模型 |
| `lrt_all_routes.json`、`chunks/`、道路、水體 | © OpenStreetMap 貢獻者（ODbL） |

地政總署資料嘅知識產權屬香港特別行政區政府，經 [Open3Dhk](https://3d.map.gov.hk/) 同 [data.gov.hk](https://data.gov.hk/) 開放下載。本遊戲將資料縮細、重新打包，並調整咗路軌旁嘅地面高度；唔係官方產品，政府亦冇為佢背書。

3D buildings, footbridges, aerial ground photographs and terrain: Lands Department, the Government of the HKSAR, which owns the intellectual property rights. The data has been reduced and repacked for this game. Routes, roads and other building outlines: © OpenStreetMap contributors (ODbL).

製作方法見 `data-pipeline/run_all.py`。
