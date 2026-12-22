# Studio Zero: `sz`

`sz` is a Claude Code plugin that keeps an agent from calling its own work done: every line that blocks completion must be seen true, of the files as they are now, by someone other than the session that made them. Its messages and procedures are in Korean.

`sz` 는 에이전트가 "다 됐습니다"라고 스스로 끝내지 못하게 하는 Claude Code 플러그인이다. 일의 종류마다 파일 하나가 무엇을 만드는지와 무엇이 참이어야 끝인지를 적고, 만드는 방법은 모델이 정한다. 완료를 막는 줄은 명령의 종료 코드, 만들지 않은 판정자, 사용자가 친 말로만 통과한다.

```
/plugin install sz --marketplace simsimhae91/sz
/sz:run product 점심 메뉴를 팀이 투표하는 한 화면
```

- **필요한 것:** Claude Code, Node 22 이상. 기본 판정자에는 ChatGPT 로 로그인한 Codex CLI 가 필요하고, 없으면 Claude 서브에이전트가 판정한다. 도구마다 더 필요한 것은 [plugin/README.md](plugin/README.md)에 있다.
- **시험한 환경:** macOS. 키체인과 `sips` 를 쓰는 도구는 macOS 에서만 돈다. Linux 와 Windows 는 확인하지 않았다.
- **상태:** 실험 중이다. 파는 제품이나 게임을 끝까지 만든 기록은 아직 없다.

**설치하기 전에:** 켜 두면 모든 Claude Code 세션에서 친 말을 이 컴퓨터에 저장하고, `sz judge` 는 프로젝트의 사본을 Codex 에게 읽힌다. 무엇이 어디에 남고 나가는지는 [plugin/README.md 의 '저장하는 것과 내보내는 것'](plugin/README.md#저장하는-것과-내보내는-것)에 있다.

문서: [쓰는 법](plugin/README.md) · [절차 파일의 형식](plugin/lifecycles/LIFECYCLE.md) · [서브에이전트 토큰 줄이기](docs/guides/worker-token-efficiency.md). 시험은 `npm test`. 라이선스는 [MIT](LICENSE).
