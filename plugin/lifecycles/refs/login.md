# 로그인 사실 (카카오·Google)

모델이 모를 수 있는 것만 적는다. 제공자의 콘솔은 2026-11-14, CLI 는 2026-12-04 에 확인한 것이라 바뀌었을 수 있다. 키의 값은 어디에도 적지 않는다.

## 도는 방식

- 제공자마다 주인의 개발자 앱 하나를 이 컴퓨터에서 만드는 모든 제품이 같이 쓴다. 출하하는 제품은 자기 앱을 따로 만든다.
- 키는 키체인 서비스 `studio-zero` 의 `login/kakao/client-id`, `login/kakao/client-secret`, `login/google/client-id`, `login/google/client-secret` 이다. 있는지는 `sz-keys need …` 로 보고, 서버에는 `sz-keys run <NAME>=<id>… -- <명령>` 으로 환경 변수로만 준다. client id 는 공개되는 값이고, 시크릿은 서버에만 간다.
- 제공자는 등록된 주소와 글자 하나까지 같은 곳으로만 사람을 돌려보내고, 제품마다 포트가 다르다. 그래서 두 콘솔에 등록하는 주소는 중계의 것 하나다: `http://localhost:49210/oauth/callback` (`sz-login address`). 제품마다 주소를 등록해 달라고 주인에게 묻지 않는다.
- 중계는 `sz-login relay start`, 백엔드 등록은 `sz-login register --api <주소> --dir <제품 폴더>`(중계가 꺼져 있으면 켠다). 둘 다 명령 샌드박스 밖에서. 중계는 돌아온 사람의 `state` 로 그 로그인을 시작한 백엔드를 찾는다. 컴퓨터를 다시 켜면 꺼져 있다. 파일은 `~/.studio-zero/logins/` 에 있다.

## Supabase 로컬 스택 (CLI 2.122.0)

- stack 모드로 띄운다: `SUPABASE_EXPERIMENTAL_STACK=1 SUPABASE_TELEMETRY_DISABLED=1 DO_NOT_TRACK=1`. 중계는 스택의 데이터베이스 컨테이너에 `auth.flow_state` 를 물어 사람을 `<API_URL>/auth/v1/callback` 으로 넘긴다. OrbStack 에 `/var/run/docker.sock` 이 없으면 `DOCKER_HOST=unix://$HOME/.orbstack/run/docker.sock`.
- `supabase/config.toml` 에는 키가 있는 제공자만 적는다. google 도 같은 모양이다. `[auth]` 의 `additional_redirect_urls` 에 `"http://localhost:*", "http://localhost:*/**", "http://127.0.0.1:*", "http://127.0.0.1:*/**"` 를 더한다.
  ```toml
  [auth.external.kakao]
  enabled = true
  client_id = "env(SZ_LOGIN_KAKAO_CLIENT_ID)"
  secret = "env(SZ_LOGIN_KAKAO_SECRET)"
  redirect_uri = "http://localhost:49210/oauth/callback"
  ```
  `client_id` 를 `env()` 로 띄워 본 적은 없다. 되지 않으면 공개되는 값이므로 값 그대로 적는다.
- 띄우기: `sz-keys run SZ_LOGIN_KAKAO_CLIENT_ID=login/kakao/client-id SZ_LOGIN_KAKAO_SECRET=login/kakao/client-secret SZ_LOGIN_GOOGLE_CLIENT_ID=login/google/client-id SZ_LOGIN_GOOGLE_SECRET=login/google/client-secret -- supabase start --runtime docker --exclude studio,analytics --eager --output-format json`. 그 스택에 하는 `supabase` 명령은 모두 같은 `sz-keys run` 으로 감싼다. 설정을 바꿨으면 먼저 `supabase stop`. 그다음 출력의 `API_URL` 로 `sz-login register --api <API_URL>`.
- `--eager` 가 없으면 스택은 1분 쉬면 서비스를 재운다. 깨는 데 46초가 걸려 로그인이 빈 창에서 멈춘 적이 있다.
- `supabase stop` 은 폴더와 git 브랜치로 스택을 찾는다. 띄운 뒤에 브랜치가 바뀌었으면 아무것도 찾지 못하고도 0 으로 끝난다. 그때는 `~/.supabase/stacks/*/state.json` 의 `identity.projectRoot` 로 찾아 `supabase stop --stack-id <id> --output-format json` 으로 내리고, 답의 `stopped` 나 `not_running` 에 그 id 가 있는지 본다. 내리는 명령에도 stack 모드의 환경 변수를 준다. (도움말로 확인했고 그렇게 내려 보지는 않았다)
- 띄우기 전에 `docker ps` 로 무엇이 돌고 있는지 본다. 전에 내리지 않은 스택이 컨테이너 엔진과 함께 올라올 수 있다.
- 호스팅된 프로젝트(`--linked`, `--project-ref`, `login`, `link`, `db push`)에는 쓰지 않는다. 주인이 출시 절차에서 다룬다.

## 제품 자기 서버 (실제 제공자로는 안 해 봄)

- 서버를 `sz-keys run KAKAO_CLIENT_ID=login/kakao/client-id KAKAO_CLIENT_SECRET=login/kakao/client-secret -- <서버 실행 명령>` 으로 띄운다. Google 은 `GOOGLE_CLIENT_ID`, `GOOGLE_CLIENT_SECRET`.
- 제공자로 보낼 때 `redirect_uri` 는 중계 주소, `state` 는 `sz-<register 한 포트>-<임의 문자 16자 이상>`. 중계는 그 사람을 `<api>/oauth/callback?code=…&state=…` 로 넘긴다. 서버는 쿠키의 state 와 맞춰 보고, 코드를 토큰으로 바꿀 때도 같은 `redirect_uri` 를 보낸다. register 한 주소와 브라우저가 연 주소의 호스트가 같아야 쿠키가 따라온다.

## 한계와 콘솔

- 주소가 localhost 라 이 컴퓨터의 브라우저와 iOS 시뮬레이터에서만 된다. 동의 화면에는 공용 앱의 이름이 나온다.
- 카카오(developers.kakao.com/console/app): 앱 생성 → 비즈니스 정보의 개인 개발자 비즈 앱(이메일을 받으려면 필요) → 카카오 로그인 ON → 동의항목 닉네임·프로필 사진·이메일 → REST API 키의 리다이렉트 URI(10개까지)에 중계 주소 → 클라이언트 시크릿 발급, 활성화 ON. REST API 키가 client id 다.
- Google(console.cloud.google.com): Google Auth Platform > Audience External → Test users 에 로그인할 계정(Testing 인 동안 100명까지, 넣은 계정만 됨) → Clients > Web application 의 Authorized redirect URIs 에 중계 주소. 시크릿 전체는 만들 때 한 번만 보인다. 반영에 5분에서 몇 시간 걸린다.
- 키가 없으면 `sz-keys need …` 가 출력하는 줄을 주인에게 그대로 전한다. 그동안은 이메일 로그인으로 만들고, 다른 제공자로 흉내 내지 않는다.
- 안 될 때: 카카오 KOE006 주소 불일치, KOE205 동의항목에 없는 것을 요청함, KOE004 로그인 꺼짐. Google `redirect_uri_mismatch`, `access_denied`(Test users 에 없음). `localhost:49210` 에 연결할 수 없으면 중계가 꺼진 것이다.
