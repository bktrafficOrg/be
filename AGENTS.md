# AGENTS.md

## system design

BKTraffic quản lý graph vùng đường bộ mà các agent phụ trách trong mạng federated learning. Agent đăng ký các tuyến mình quản lý. Server đối chiếu từng tuyến với graph hiện tại để dùng chung node nếu vùng phủ đủ giống nhau. Graph có thể dùng để xác định agent phụ trách một vùng khi điều phối tác vụ học liên kết. Repo hiện triển khai xác thực người dùng và agent, cấp agent theo hạn mức, quản lý topology và tiếp nhận kết quả dự đoán theo node. Điều phối vòng học, huấn luyện tại agent và tổng hợp cập nhật mô hình thuộc phạm vi phát triển sau.

### Mô hình dữ liệu

| Entity | Dữ liệu và vai trò |
| --- | --- |
| [`UserEntity`](src/control-plane/identity/entities/user.entity.ts) | Collection `users`. Lưu email, thông tin xác thực, vai trò, trạng thái và hạn mức cấp agent. Tài khoản người dùng mới có gói Free và một suất agent công khai. |
| [`AgentEntity`](src/control-plane/agents/entities/agent.entity.ts) | Collection `agents`. `_id` là UUID do server cấp. `managedNodes` chứa các UUID của node mà agent quản lý. API lưu thêm `createdAt` và `updatedAt`. Agent đã cấp có chủ sở hữu, SHA-256 của API key ngẫu nhiên 256 bit và trạng thái. |
| [`NodeEntity`](src/topology/entities/node.entity.ts) | Collection `nodes`. Mỗi node lưu UUID trong `_id`. `h3Cells` chứa chuỗi ô H3 của tuyến gốc, sau đó là các ô được bổ sung qua đăng ký. `coordinates` lưu tọa độ tuyến gốc nếu có. |
| [`AuditLogEntity`](src/control-plane/audit/entities/audit-log.entity.ts) | Collection `audit_logs`. Ghi nối tiếp sự kiện cho các thay đổi thành công. |
| Hàng khóa | Bảng `topology_locks`. Hàng `_id: 'topology'` có trường `version` được tăng trong mỗi transaction ghi graph để các thao tác cạnh tranh cập nhật cùng một hàng. |

Agent và node có quan hệ nhiều-nhiều. Index trên `nodes.h3Cells` phục vụ truy vấn node ứng viên và cho phép nhiều tuyến đi qua cùng một ô. Index trên `agents.managedNodes` phục vụ tìm agent còn tham chiếu đến node khi hủy đăng ký. Dùng cùng một `H3RESOLUTION` trên tất cả instance ghi vào cùng graph.

PostgreSQL lưu graph và quan hệ quản lý. Redis dùng chung bộ đếm giới hạn tần suất và cache chuỗi ô H3 tính từ các tuyến, kể cả khi lượt đăng ký sau đó bị từ chối. Các lượt đăng ký và hủy đăng ký xác định node cần dùng lại hoặc cần xóa từ dữ liệu PostgreSQL.

## service

| Thành phần | Trách nhiệm |
| --- | --- |
| [`main.ts`](src/main.ts) và [`AppModule`](src/app.module.ts) | Khởi động HTTP NestJS với Express, đọc cổng từ cấu hình và bật shutdown hooks. `AppModule` nạp cấu hình toàn cục và kết nối PostgreSQL qua `PostgresModule`. Schema Mongoose được dùng để kiểm tra và ép kiểu dữ liệu trên các bảng JSONB. |
| [`ControlPlaneModule`](src/control-plane/control-plane.module.ts) | Xác thực JWT và API key, cấp agent, thu hồi khi đình chỉ người dùng, tiếp nhận dữ liệu và ghi audit. |
| [`TopologyModule`](src/topology/topology.module.ts) | Kết nối phần quản lý graph với bộ guard và kho lưu trữ. |
| [`TopologyController`](src/topology/topology.controller.ts) | Xác thực payload bằng `StandardSchemaValidationPipe` và [Zod](src/topology/dto/register.dto.ts). Endpoint lấy thông tin và hủy đăng ký kiểm tra quyền chủ sở hữu hoặc admin và xác thực ID UUID v4. |
| [`TopologyService`](src/topology/topology.service.ts) | Khớp từng đường với node có tỷ lệ trùng cao nhất, quyết định chấp nhận đăng ký và điều phối lấy thông tin hoặc hủy đăng ký. |
| [`H3CoverageService`](src/topology/h3-coverage.service.ts) và [`RedisCoverageCache`](src/topology/storage/redis-coverage.cache.ts) | Chuyển các đường thành chuỗi ô H3, áp dụng giới hạn số điểm và số ô duyệt. Redis cache kết quả theo đường với TTL. Khi Redis gặp lỗi, service tính trực tiếp từ tọa độ. |
| [`RegistrationRepository`](src/topology/storage/registration.repository.ts) | Đọc ứng viên, cập nhật agent và ghi vùng phủ node trong transaction, lấy thông tin agent nhất quán và xóa node mồ côi. |

### Thư mục control plane

`ControlPlaneModule` kết nối các module theo chức năng. Mỗi module đặt controller, service và repository gần phần nghiệp vụ mà chúng phục vụ.

| Thư mục | Trách nhiệm |
| --- | --- |
| `src/control-plane/identity/` | Đăng nhập, phiên refresh, JWT, phân quyền người dùng và thay đổi trạng thái tài khoản. |
| `src/control-plane/agents/` | Cấp và thu hồi agent, xác thực API key và truy cập collection `agents`. |
| `src/control-plane/submissions/` | Kiểm tra quyền theo node, xác thực batch dự đoán và lưu kết quả. |
| `src/control-plane/audit/` | Ghi audit trong transaction của nghiệp vụ. |
| `src/control-plane/rate-limit/` | Giới hạn tần suất dùng chung qua Redis. |
| `src/control-plane/subscriptions/` | Quy trình đăng ký, duyệt, nâng cấp và hủy gói. |
| `src/control-plane/notifications/` | Gửi email yêu cầu duyệt cho admin và email kích hoạt gói cho người dùng. |
| `src/control-plane/commands/` | Lệnh vận hành để tạo người dùng và cấp lại quyền cho agent cũ. |

### Gói sử dụng

`subscriptions` lưu lịch sử đăng ký. Gói `FREE` có một suất agent công khai và được kích hoạt khi tạo tài khoản. Gói `PLUS` có mười suất và thanh toán trực tiếp qua payOS. Mỗi người dùng có tối đa một gói đang hoạt động và một yêu cầu chờ. Khi đổi gói, giữ bản ghi cũ ở trạng thái `SUPERSEDED` và cập nhật quota theo gói mới trong cùng transaction. Plus thu 2.000 VND một lần. Yêu cầu Plus bắt đầu ở trạng thái `AWAITING_PAYMENT` và server kích hoạt sau khi xác nhận đã thanh toán qua payOS. Khi hủy hoặc hết hạn gói Plus, kích hoạt Free trong cùng transaction và chuyển các agent mới hơn vượt hạn mức sang Private để chạy cục bộ. Hủy yêu cầu đang chờ giữ nguyên gói hiện tại.

### HTTP API

| Endpoint | Kết quả |
| --- | --- |
| `GET /auth/providers` | Cho console biết Google OAuth đã được cấu hình hay chưa. |
| `POST /auth/login`, `GET /auth/google`, `GET /auth/google/callback`, `POST /auth/refresh`, `POST /auth/logout` | Đăng nhập bằng mật khẩu hoặc Google, làm mới hoặc kết thúc phiên. Lần đầu đăng nhập Google bằng email chưa có sẽ tạo tài khoản người dùng. |
| `POST /users/me/subscriptions`, `GET /users/me/subscriptions`, `DELETE /users/me/subscriptions/:subscriptionId` | Người dùng gửi yêu cầu Free hoặc Plus, xem lịch sử và hủy gói hoặc yêu cầu. |
| `GET /users/subscription-requests`, `POST /users/subscription-requests/:subscriptionId/approve` | Admin xem và duyệt yêu cầu Free cũ. |
| `POST /users/me/enroll-free-tier` | Route tương thích để gửi yêu cầu Free Tier. |
| `GET /users/free-tier-requests` | Admin xem danh sách yêu cầu chờ duyệt từ tài khoản đang hoạt động. |
| `POST /users/:userId/approve-free-tier` | Admin duyệt yêu cầu, tăng hạn mức lên 1 và ghi audit trong cùng transaction. Email kích hoạt được gửi sau khi commit. |
| `GET /users`, `POST /users` | Admin liệt kê hoặc tạo tài khoản người dùng. |
| `GET /users/me`, `PATCH /users/me`, `DELETE /users/me`, `DELETE /users/:userId` | Xem hồ sơ, đổi tên hiển thị hoặc xóa tài khoản người dùng. Route theo ID dành cho admin. |
| `POST /auth/password/change`, `POST /auth/password/forgot`, `POST /auth/password/reset` | Đổi hoặc đặt lại mật khẩu cục bộ. Đổi thành công kết thúc mọi phiên đăng nhập người dùng. |
| `GET /users/subscription-plans`, `POST /users/subscription-requests/:subscriptionId/reject` | Xem danh mục gói và từ chối yêu cầu đăng ký (admin). |
| `POST /users/me/subscriptions/:subscriptionId/checkout`, `POST /users/me/subscriptions/:subscriptionId/payment/sync`, `POST /payments/payos/webhook` | Tạo và đối soát thanh toán Plus qua payOS. |
| `GET /agents`, `GET /agents/:agentId`, `PUT /agents/:agentId/status` | Liệt kê agent, đọc trạng thái và bật hoặc tạm dừng. Người dùng chỉ thao tác agent của mình. Agent tạm dừng giữ khóa, node và hạn mức. |
| `POST /agents` | Người dùng gửi tọa độ tuyến và cấp agent trong hạn mức. Sau khi topology commit, phản hồi gồm `agentId`, `managedNodes` và `apiKey` dùng để cấu hình thiết bị. Khóa gốc được trả một lần. |
| `PUT /users/:userId/status` | Admin cập nhật trạng thái người dùng. Khi đình chỉ, thu hồi các agent của tài khoản trong cùng transaction. |
| `POST /nodes/submissions` | Agent gửi batch JSON từ 1 đến 100 dự đoán vận tốc cho các node mình quản lý. Trả `201` với `submissionIds` hoặc `403` cho cả batch nếu có node ngoài quyền. Các route có `:nodeId` yêu cầu toàn bộ batch khớp ID trên URL. |
| `POST /agents/:agentId/routes` | Chủ sở hữu thêm tuyến bằng JWT. Agent cũ chưa có tuyến nhận khóa mới sau khi đăng ký thành công. |
| `POST /topology/register` | Agent gửi API key và nhận `200` với `agentId` và `managedNodes`. Payload sai hoặc vượt giới hạn số điểm trả `400`. Tuyến không ánh xạ được hoặc vượt ngân sách duyệt ô H3 trả `422`. Request không tạo node và không bổ sung ô H3 trả `409`. |
| `POST /agents/:agentId/rotate-key` | Chủ sở hữu hoặc admin cấp khóa mới và vô hiệu khóa cũ ngay khi commit. |
| `PUT /topology/agents/:agentId/nodes`, `PUT /topology/agents/:agentId/nodes/:nodeId`, `DELETE /topology/agents/:agentId/nodes/:nodeId`, `POST /topology/agents/:agentId/nodes/:nodeId/transfer` | Sửa quyền quản lý node bằng JWT. Admin có thể thêm node theo ID và chuyển node giữa các agent. Chủ sở hữu có thể gỡ các node của agent mình. |
| `GET /topology/agents/:agentId` | `200` với `agentId`, danh sách UUID `managedNodes` và dữ liệu đầy đủ trong `nodes`. Repository đọc agent và populate node trong cùng một transaction. |
| `DELETE /topology/agents/:agentId` | `204` sau khi xóa agent cùng các node vừa mất agent quản lý cuối cùng. |

Hai endpoint dùng `agentId` trả `400` nếu ID sai định dạng UUID v4 và trả `404` nếu agent không tồn tại.

### Luồng đăng ký và hủy đăng ký

1. DTO nhận `path` hoặc `paths` và chuẩn hóa tọa độ `{ lat, lng }` hoặc `[lat, lng]` thành object. Mỗi đường cần ít nhất hai điểm khác nhau. Schema strict từ chối trường dư, gồm ID do client tự gửi.
2. Service tính chuỗi H3 trước khi mở transaction. Khóa cache `topology:coverage:v2:<digest>` dựa trên độ phân giải, giới hạn duyệt ô và các tuyến đã chuẩn hóa. Khi cache miss, `h3-js` nối các ô giữa từng cặp điểm liên tiếp. Chuỗi kết quả giữ thứ tự di chuyển và các lần quay lại một ô.
3. Trong mỗi lượt transaction, repository truy vấn `nodes` một lần bằng `h3Cells: { $in: cells }`, lấy `_id` và `h3Cells` của các node ứng viên. Service lập chỉ mục ô → ID node trong bộ nhớ. Tỷ lệ trùng của từng tuyến bằng số ô duy nhất giao với node chia cho số ô duy nhất trên tuyến.
4. Dùng lại node có tỷ lệ cao nhất nếu đạt ngưỡng và nối thêm các ô H3 còn thiếu vào node đó, mỗi ô mới một lần. Khi bằng điểm, chọn ID nhỏ hơn theo thứ tự từ điển. Mỗi tuyến còn lại tạo một node mới. Chỉ cập nhật agent khi request tạo node hoặc mở rộng vùng phủ H3. Thêm các ID vào `managedNodes` và ghi vùng phủ trong cùng transaction. `managedNodes` lưu mỗi ID một lần. `coordinates` tiếp tục lưu tuyến gốc.
5. Khi hủy đăng ký, repository xóa agent trong transaction rồi tìm các agent còn tham chiếu đến node của agent vừa xóa. Chỉ xóa các node còn lại sau khi loại khỏi tập ứng viên những node vẫn có agent quản lý.

Khi khởi động, repository đợi model và index sẵn sàng rồi khởi tạo hàng khóa. Đăng ký và hủy đăng ký cùng cập nhật khóa trước khi đọc graph. Điều này tuần tự hóa các lượt ghi, kể cả khi hai request cùng lúc chưa tìm thấy ứng viên. Transaction PostgreSQL dùng mức cô lập `SERIALIZABLE` và được thử lại khi xảy ra lỗi tuần tự hóa hoặc deadlock. Truy vấn GET dùng snapshot riêng để tránh lấy tham chiếu và node ở hai thời điểm khác nhau.

### Tiếp nhận kết quả dự đoán

`ApiKeyGuard` đọc khóa và danh sách node trong một truy vấn theo UUID agent. `NodeAccessGuard` kiểm tra node trên URL và các node trong batch trước khi ghi. Transaction cập nhật một trường phiên bản trên agent với điều kiện agent còn hoạt động và quản lý mọi node trong batch. Thao tác này đồng bộ với việc thu hồi hoặc xóa agent. PostgreSQL ghi kết quả, audit và cập nhật heartbeat của từng node trong cùng transaction. Heartbeat dùng thời điểm server nhận batch và được tính theo `AGENT_TIMEOUT_MINUTES` (mặc định 5).

### Cấu hình, migration và kiểm thử

[`application.config.ts`](src/config/application.config.ts) xác thực cấu hình khi khởi động. Dùng [`.env.example`](.env.example) làm mẫu.

| Nhóm | Biến và giá trị mặc định |
| --- | --- |
| HTTP | `PORT=3000` |
| Xác thực | `AUTH_JWT_SECRET`, `AUTH_SECURE_COOKIES`, `GOOGLE_CLIENT_ID`, `GOOGLE_CLIENT_SECRET`, `GOOGLE_REDIRECT_URI` |
| Topology | `H3RESOLUTION=12`, `TOPOLOGY_OVERLAP_THRESHOLD=0.5`, `TOPOLOGY_MAX_POINTS=2000`, `TOPOLOGY_MAX_TRAVERSED_CELLS=20000` |
| PostgreSQL | `POSTGRES_URL=postgresql://bktraffic:bktraffic@127.0.0.1:5432/bktraffic`, `POSTGRES_TIMEOUT_MS=5000` |
| Redis | `REDIS_URL=redis://127.0.0.1:6379`, `REDIS_CACHE_TTL_SECONDS=300`, `REDIS_TIMEOUT_MS=1000` |

- Chạy `docker compose -f ../docker-compose.yml up -d --wait postgres redis` từ `bktraffic-service` để khởi động PostgreSQL và Redis trên localhost. [Docker Compose](../docker-compose.yml)
- Chạy `docker build -t bktraffic-be:latest .` từ `bktraffic-service`. Dùng Compose để chạy image đã build hoặc pull image từ registry. Image dùng Node.js 24, chạy dưới user `node` và phục vụ API. [Hướng dẫn chạy container](README.md#package-and-run-the-control-plane)
- Để nhập MongoDB, cấu hình `MONGODB_URI` và `POSTGRES_URL`, rồi chạy `npm run migrate:postgres` trên database PostgreSQL trống trước khi khởi động API. [Quy trình import](README.md#import-an-existing-mongodb-database)
- Nếu còn dữ liệu trong bảng `client` sau khi import, dừng traffic ghi rồi chạy `npm run build` và `npm run migrate:topology` trước khi mở lại API. Script giữ UUID agent và collection cũ, tách các tuyến thành document node và tính lại H3 cho bản ghi chỉ có `paths`. Agent cũ cần chạy `npm run --silent enroll:legacy-agent` để nhận API key và gắn với người dùng theo hướng dẫn trong README. Dùng cùng độ phân giải H3 của dữ liệu cũ. Có thể chạy lại khi migration dừng giữa chừng, trong thời gian chuyển đổi. [Script migration](src/topology/storage/migrate-client-topology.ts)
- Khi nâng cấp từ Free Tier cũ, dừng traffic ghi rồi chạy `npm run build` và `npm run migrate:subscriptions`.
- Kiểm tra bằng `npm run build`, `npm run lint`, `npm test` và `npm run test:e2e`. E2e mặc định kiểm tra hợp đồng HTTP với provider giả. Đặt `BKTRAFFIC_TEST_POSTGRES_URL` để chạy thêm ca rollback, ghi đồng thời và xóa node mồ côi trên các schema PostgreSQL tạm. Đặt thêm `BKTRAFFIC_TEST_MONGODB_URI` để chạy ca nhập dữ liệu từ replica set MongoDB. [HTTP e2e](test/app.e2e-spec.ts) · [PostgreSQL e2e](test/topology.postgres.e2e-spec.ts)

## NestJS

This app's version of NestJS is likely newer than what you know. https://docs.nestjs.com/llms.txt indexes its documentation, with a markdown page per chapter.

Nest has first-party packages for these, so check them before adding another library or writing your own:

- Databases: [`@nestjs/typeorm`](https://docs.nestjs.com/data/typeorm.md), [`@nestjs/drizzle`](https://docs.nestjs.com/data/drizzle.md), [`@nestjs/mongoose`](https://docs.nestjs.com/data/mongodb.md), [`@nestjs/sequelize`](https://docs.nestjs.com/data/sequelize.md).
- OpenAPI: [`@nestjs/swagger`](https://docs.nestjs.com/openapi/introduction.md). GraphQL: [`@nestjs/graphql`](https://docs.nestjs.com/graphql/quick-start.md). WebSockets: [`@nestjs/websockets`](https://docs.nestjs.com/websockets/gateways.md). Microservices: [`@nestjs/microservices`](https://docs.nestjs.com/microservices/basics.md).
- Sign-in: [`@nestjs/authentication`](https://docs.nestjs.com/security/authentication.md). Permissions: [`@nestjs/authorization`](https://docs.nestjs.com/security/authorization.md). Rate limiting: [`@nestjs/throttler`](https://docs.nestjs.com/security/rate-limiting.md).
- Configuration: [`@nestjs/config`](https://docs.nestjs.com/application/configuration.md). Caching: [`@nestjs/cache-manager`](https://docs.nestjs.com/data/caching.md). Health checks: [`@nestjs/terminus`](https://docs.nestjs.com/reliability/terminus.md). Events inside the app: [`@nestjs/event-emitter`](https://docs.nestjs.com/application/events.md).
- Email: [`@nestjs/mail`](https://docs.nestjs.com/application/mail.md). Files, S3 included: [`@nestjs/storage`](https://docs.nestjs.com/application/file-storage.md). Translations: [`@nestjs/i18n`](https://docs.nestjs.com/application/i18n.md).
- Retries, timeouts and circuit breakers: [`@nestjs/resilience`](https://docs.nestjs.com/reliability/resilience.md).
- Idempotency keys: [`@nestjs/idempotency`](https://docs.nestjs.com/reliability/idempotency.md). Transactional outbox: [`@nestjs/outbox`](https://docs.nestjs.com/reliability/outbox.md). Sending and receiving webhooks: [`@nestjs/webhooks`](https://docs.nestjs.com/http/webhooks.md).
- Queues: [`@nestjs/bullmq`](https://docs.nestjs.com/application/queues.md). Scheduled jobs: [`@nestjs/schedule`](https://docs.nestjs.com/application/task-scheduling.md).
- Running a scheduled job on one instance, and locks: [`@nestjs/locks`](https://docs.nestjs.com/reliability/locks.md). Processes that take days: [`@nestjs/workflows`](https://docs.nestjs.com/reliability/workflows.md).
- Language models, tools and agents: [`@nestjs/ai`](https://docs.nestjs.com/ai/overview.md). MCP servers: [`@nestjs/mcp`](https://docs.nestjs.com/mcp/overview.md).

Use `class-validator` and `class-transformer` with Nest's `ValidationPipe` for simple HTTP DTOs. Use built-in pipes for a single route parameter. Use Zod for payloads with multiple shapes or cross-field checks and for configuration or token schemas. Bind the pipe to the relevant route or parameter. [NestJS validation](https://docs.nestjs.com/application/validation.md)

`NodeAdapter` from `@nestjs/platform-node` is the fastest HTTP adapter, ahead of Fastify (https://docs.nestjs.com/http/performance.md).

A route handler can return a web `Response`, a `ReadableStream` or an async generator, and Nest streams it as it's produced (https://docs.nestjs.com/http/streaming-responses.md).

Nest's packages are ESM only, and this project is ESM too: relative imports end in `.js`, `__dirname` doesn't exist (use `import.meta.dirname`), and tests run on Vitest, so mocks are `vi.fn()`, not `jest.fn()`.

Unit tests sit beside the code as `*.spec.ts`. The e2e suite lives in `test/`.

When a task says how to test, follow it. When it says nothing, cover the behaviour you change with focused tests rather than adding broad e2e suites.

## Production data: NestJS Observe

This app's production telemetry - traces, errors, logs and metrics - goes to [NestJS Observe](https://observe.nestjs.com). Until `ObserveModule` is registered in `src/app.module.ts`, nothing is sent: `npx @nestjs/observe link` sets it up in one step - it installs `@nestjs/observe`, wires it into the app, and writes the key pair (`OBSERVE_APP_KEY`, `OBSERVE_APP_SECRET`) to `.env`.

When a task depends on how the app behaves in production - an error users hit, a slow endpoint, a failing job, whether a release made things worse - work from that data, not from the code alone:

- The Observe MCP server answers those questions directly: errors with their traces and logs, slow operations, jobs, and what a release changed (`find_regressions`, `diff_release`). It is included on the Pro plan and above. In Claude Code: `claude mcp add observe --transport http https://observe-api.nestjs.com/mcp`, and the client opens a browser to approve. Other clients: https://www.observe.nestjs.com/documentation/mcp
- Without it, the user can open the request or error in the Observe dashboard and click **Copy agent prompt**, which hands over that page's trace, stack and logs as text.
