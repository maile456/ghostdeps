FROM python:3.12-slim
WORKDIR /app
COPY requirements.txt .
RUN pip install --no-cache-dir -r requirements.txt fastapi-magic-router
RUN pip install uvicorn[standard]
COPY . .
CMD ["uvicorn", "app:app"]
