# CI/CD 配置指南

## GitHub Actions 工作流

本项目配置了自动化的 CI/CD 流程，使用 GitHub Actions。

### 工作流文件

- `.github/workflows/ci.yml` - 主 CI/CD 配置文件

### 自动化流程

#### 1. 测试 (Test)
**触发条件**: 
- Push 到 main/master 分支
- Pull Request

**执行内容**:
- 在 Node.js 18.x 和 20.x 上运行测试
- 安装依赖
- 编译 TypeScript
- 运行 Jest 测试
- 上传测试结果

#### 2. 代码检查 (Lint)
**触发条件**: 同上

**执行内容**:
- TypeScript 类型检查
- 代码规范检查

#### 3. 发布 (Publish)
**触发条件**: 
- Push 到 main 分支
- 所有测试通过

**执行内容**:
- 编译项目
- 发布到 npm

---

## 配置步骤

### 1. 设置 npm Token

1. 登录 npm: https://www.npmjs.com/
2. 创建 Access Token:
   - 进入 Account Settings → Access Tokens
   - 创建 Automation Token
3. 在 GitHub 仓库设置中添加 Secret:
   - Settings → Secrets and variables → Actions
   - New repository secret
   - Name: `NPM_TOKEN`
   - Value: 你的 npm token

### 2. 自定义配置

#### 修改 Node.js 版本

编辑 `.github/workflows/ci.yml`:

```yaml
strategy:
  matrix:
    node-version: [18.x, 20.x, 22.x]  # 添加新版本
```

#### 添加 Ubuntu 测试

```yaml
test:
  runs-on: ${{ matrix.os }}
  strategy:
    matrix:
      os: [windows-latest, ubuntu-latest]
```

#### 添加代码覆盖率

在 `package.json` 中添加:

```json
{
  "scripts": {
    "test:coverage": "jest --coverage"
  }
}
```

在 `ci.yml` 中添加:

```yaml
- name: Run tests with coverage
  run: npm run test:coverage

- name: Upload coverage to Codecov
  uses: codecov/codecov-action@v3
  with:
    file: ./coverage/coverage-final.json
```

---

## 本地测试 CI/CD

### 使用 act 工具

[act](https://github.com/nektos/act) 可以在本地运行 GitHub Actions。

```bash
# 安装 act
npm install -g act

# 本地运行所有工作流
act

# 运行特定工作流
act -j test
act -j lint
act -j publish

# 使用不同的 Node.js 版本
act -j test --matrix node-version:18.x
```

---

## 添加其他 CI/CD 服务

### Azure Pipelines

创建 `azure-pipelines.yml`:

```yaml
trigger:
- main

pool:
  vmImage: 'windows-latest'

steps:
- task: NodeTool@0
  inputs:
    versionSpec: '20.x'
  displayName: 'Install Node.js'

- script: |
    npm install
    npm run build
    npm test
  displayName: 'Install, build and test'
```

### GitLab CI

创建 `.gitlab-ci.yml`:

```yaml
stages:
  - test
  - build
  - deploy

test:
  stage: test
  image: node:20
  script:
    - npm install
    - npm run build
    - npm test

build:
  stage: build
  image: node:20
  script:
    - npm install
    - npm run build
  artifacts:
    paths:
      - dist/

deploy:
  stage: deploy
  image: node:20
  script:
    - npm publish
  only:
    - main
```

---

## 监控和通知

### 添加邮件通知

在 `ci.yml` 中添加:

```yaml
notifications:
  email:
    on_success: change
    on_failure: always
    recipients:
      - team@example.com
```

### 添加 Slack 通知

```yaml
- name: Notify Slack
  if: failure()
  uses: 8398a7/action-slack@v3
  with:
    status: ${{ job.status }}
    text: CI/CD Pipeline Failed
  env:
    SLACK_WEBHOOK_URL: ${{ secrets.SLACK_WEBHOOK }}
```

---

## 故障排除

### 构建失败

1. 检查 Actions 日志
2. 本地运行相同命令
3. 检查依赖版本兼容性

### 测试超时

```yaml
- name: Run tests
  run: npm test
  env:
    CI: true
    JEST_TIMEOUT: 60000
```

### 发布失败

1. 检查 npm token 是否过期
2. 检查 package.json 版本是否已更新
3. 检查是否有未解决的合并冲突

---

## 最佳实践

1. **保持快速**: CI/CD 应该在 10 分钟内完成
2. **缓存依赖**: 使用 `cache` 加速依赖安装
3. **并行测试**: 使用 matrix 策略并行运行测试
4. **失败通知**: 配置失败时的通知机制
5. **定期更新**: 保持 Actions 版本最新

---

## 相关资源

- [GitHub Actions 文档](https://docs.github.com/en/actions)
- [Jest 文档](https://jestjs.io/docs/getting-started)
- [TypeScript 文档](https://www.typescriptlang.org/docs/)
- [npm 发布指南](https://docs.npmjs.com/packages-and-modules/contributing-packages-and-modules)
