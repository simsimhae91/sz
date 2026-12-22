# 꺼내 쓰는 도구

단계가 필요로 할 때 쓴다. 거쳐야 하는 단계가 아니고, 쓰지 않아도 완료를 막지 않는다. 여기에는 이 플러그인에 든 도구만 있다. 이 컴퓨터에 무엇이 설치돼 있고 세션에 무엇이 연결돼 있는지는 쓰기 전에 직접 확인한다.

| 도구 | 쓰임 | 부르는 법 | 필요한 것과 제약 |
|---|---|---|---|
| `sz-refs` | 레퍼런스 창고(`~/.studio-zero/references/`)에서 찾고, 새로 가져온 것을 넣는다. 처음에는 비어 있다 | `find [단어…] [--kind …] [--platform …]`, `kinds`, `show <id>`, `add --kind … --product … --what "…" --file <그림> --link <출처>` | 넣을 때는 명령 샌드박스 밖 |
| `sz-film` | 영상, 프레임 폴더, Steam 트레일러를 프레임 시트와 잰 값으로 바꾼다. 모델은 정지 화면만 본다 | `sheet <영상\|폴더\|주소\|steam:<앱 번호>> --out <폴더> [--at <초>]`, `measure`, `probe <영상> [--expect WxH] [--min-sec s]`, `fetch` | `ffmpeg`, `ffprobe` |
| `sz-image` | ChatGPT 구독의 codex 로 그림 한 장을 만든다 | `make --prompt "…" --out <경로>.png [--size WxH] [--edit <그림>] [--subject-ref <그림>] [--style-ref <그림>] [--allow-text] [--transparent]` | macOS, ChatGPT 로 로그인한 `codex`. 명령 샌드박스 밖, 백그라운드로. 기본은 글자 금지이고 영문 따옴표 문구만 `--allow-text` 로 허용한다 |
| `sz-pixel` | 도트 그림에서 고칠 곳을 세고(`audit`), 생성한 도트풍 그림을 격자로 되돌린다(`snap`) | `audit <png\|폴더>… [--frames N \| --cell W] [--json]`, `snap <입력> <출력> [--key RRGGBB] [--palette "#hex …"] [--json]` | 없음. 합격선이 없으므로 수치를 보고 사람이나 판정자가 정한다 |
| `sz-keys` | 키체인의 주인 키를 이름으로 명령에 넘긴다. 값은 출력에서 가려진다 | `list`, `need <id>…`, `run <NAME>=<id>… -- <명령>…`. 넣기(`set`)는 주인만 | macOS, 명령 샌드박스 밖. 키체인을 직접 조회하지 않는다 |
| `sz-login` | 카카오·Google 로그인 중계와 백엔드 등록 | `address`, `register --api <주소> [--dir <폴더>]`, `relay start\|stop\|status` | 명령 샌드박스 밖. 사실은 `refs/login.md` |
| `sz wait` | 다섯 번 통과하지 못한 줄에 대한 주인의 ntfy 답장을 장부에 넣는다 | `[<id>…] [--timeout <초>] [--once]` | macOS 키체인의 `notify/ntfy/topic`, `notify/ntfy/reply-topic`. 명령 샌드박스 밖 |

## 고르는 순서

- 레퍼런스: 창고와 실시간 검색을 함께 쓴다. 게임은 실제 게임 화면과 트레일러(`sz-film sheet steam:<앱 번호>`)를 본다. 무엇을 채택할지는 실제로 본 자료와 일의 목적으로 판단한다.
- 도트 캐릭터: 생성해서 시작하고 프레임 사이를 맞춘다 (`refs/game-facts.md`).

## 없는 것

- 브라우저를 띄워 누르고 화면을 남기는 명령은 없다. 세션에 있는 브라우저 도구를 쓰고, 움직임은 찍은 프레임 폴더나 녹화 파일을 `sz-film` 에 넣어 본다.
- Codex 에서는 `sz:judge` 서브에이전트와 `sz heard` 를 쓸 수 없다. 나머지 훅은 0.177.4 에서 동작을 확인했다 (2026-12-16).
