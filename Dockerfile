FROM nginx:alpine@sha256:7fc0fb4af7bf006aeb31aea88069976060f8f0a0a86b667126742cc17f4e31ae

# アプリケーションファイルをドキュメントルートにコピー
COPY local_app /usr/share/nginx/html

# Nginx設定ファイルをコピー
COPY nginx/default.conf /etc/nginx/conf.d/default.conf
