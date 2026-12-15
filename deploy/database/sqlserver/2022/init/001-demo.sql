SET NOCOUNT ON;
GO

IF DB_ID(N'dbx') IS NULL
BEGIN
    CREATE DATABASE [dbx];
END;
GO

USE [dbx];
GO

SET XACT_ABORT ON;
BEGIN TRY
    BEGIN TRANSACTION;

    IF OBJECT_ID(N'dbo.dbx_demo_meta', N'U') IS NULL
    BEGIN
        CREATE TABLE dbo.dbx_demo_meta (
            id TINYINT NOT NULL CONSTRAINT PK_dbx_demo_meta PRIMARY KEY,
            initialized_at DATETIME2(3) NOT NULL CONSTRAINT DF_dbx_demo_meta_initialized_at DEFAULT SYSUTCDATETIME()
        );
    END;

    IF NOT EXISTS (SELECT 1 FROM dbo.dbx_demo_meta WHERE id = 1)
    BEGIN
        IF OBJECT_ID(N'dbo.dbx_smoke', N'U') IS NULL
        BEGIN
            CREATE TABLE dbo.dbx_smoke (
                id INT IDENTITY(1,1) NOT NULL CONSTRAINT PK_dbx_smoke PRIMARY KEY,
                note NVARCHAR(255) NOT NULL,
                nullable_value NVARCHAR(64) NULL,
                created_at DATETIME2(3) NOT NULL CONSTRAINT DF_dbx_smoke_created_at DEFAULT SYSUTCDATETIME()
            );
            CREATE INDEX idx_dbx_smoke_note ON dbo.dbx_smoke(note);
        END;

        IF NOT EXISTS (SELECT 1 FROM dbo.dbx_smoke)
        BEGIN
            INSERT INTO dbo.dbx_smoke (note, nullable_value)
            VALUES (N'DBX smoke 中文 🚀', NULL);
        END;

        IF OBJECT_ID(N'dbo.demo_orders', N'U') IS NOT NULL
            DROP TABLE dbo.demo_orders;
        IF OBJECT_ID(N'dbo.demo_users', N'U') IS NOT NULL
            DROP TABLE dbo.demo_users;

        CREATE TABLE dbo.demo_users (
            id INT IDENTITY(1,1) NOT NULL CONSTRAINT PK_demo_users PRIMARY KEY,
            name NVARCHAR(80) NOT NULL,
            email NVARCHAR(160) NOT NULL CONSTRAINT UQ_demo_users_email UNIQUE,
            status NVARCHAR(20) NOT NULL CONSTRAINT DF_demo_users_status DEFAULT N'active',
            created_at DATETIME2(3) NOT NULL CONSTRAINT DF_demo_users_created_at DEFAULT SYSUTCDATETIME()
        );

        INSERT INTO dbo.demo_users (name, email, status) VALUES
            (N'张三', N'zhangsan@example.com', N'active'),
            (N'李四', N'lisi@example.com', N'active'),
            (N'王五', N'wangwu@example.com', N'inactive'),
            (N'赵六', N'zhaoliu@example.com', N'active'),
            (N'钱七', N'qianqi@example.com', N'active');

        CREATE TABLE dbo.demo_orders (
            id INT IDENTITY(1,1) NOT NULL CONSTRAINT PK_demo_orders PRIMARY KEY,
            user_id INT NOT NULL,
            amount DECIMAL(10,2) NOT NULL,
            status NVARCHAR(20) NOT NULL,
            ordered_at DATETIME2(3) NOT NULL CONSTRAINT DF_demo_orders_ordered_at DEFAULT SYSUTCDATETIME(),
            CONSTRAINT FK_demo_orders_users FOREIGN KEY (user_id) REFERENCES dbo.demo_users(id)
        );
        CREATE INDEX idx_demo_orders_user_id ON dbo.demo_orders(user_id);

        INSERT INTO dbo.demo_orders (user_id, amount, status, ordered_at)
        SELECT id, 128.00, N'paid', '2026-01-05T10:00:00' FROM dbo.demo_users WHERE email = N'zhangsan@example.com';
        INSERT INTO dbo.demo_orders (user_id, amount, status, ordered_at)
        SELECT id, 59.90, N'paid', '2026-01-06T14:30:00' FROM dbo.demo_users WHERE email = N'lisi@example.com';
        INSERT INTO dbo.demo_orders (user_id, amount, status, ordered_at)
        SELECT id, 499.00, N'pending', '2026-01-07T09:15:00' FROM dbo.demo_users WHERE email = N'wangwu@example.com';
        INSERT INTO dbo.demo_orders (user_id, amount, status, ordered_at)
        SELECT id, 36.50, N'cancelled', '2026-01-08T18:40:00' FROM dbo.demo_users WHERE email = N'zhaoliu@example.com';
        INSERT INTO dbo.demo_orders (user_id, amount, status, ordered_at)
        SELECT id, 1024.00, N'paid', '2026-01-09T11:05:00' FROM dbo.demo_users WHERE email = N'qianqi@example.com';
        INSERT INTO dbo.demo_orders (user_id, amount, status, ordered_at)
        SELECT id, 88.80, N'paid', '2026-01-10T16:20:00' FROM dbo.demo_users WHERE email = N'zhangsan@example.com';
        INSERT INTO dbo.demo_orders (user_id, amount, status, ordered_at)
        SELECT id, 12.90, N'refunded', '2026-01-11T08:55:00' FROM dbo.demo_users WHERE email = N'lisi@example.com';
        INSERT INTO dbo.demo_orders (user_id, amount, status, ordered_at)
        SELECT id, 256.00, N'pending', '2026-01-12T13:10:00' FROM dbo.demo_users WHERE email = N'qianqi@example.com';

        INSERT INTO dbo.dbx_demo_meta (id) VALUES (1);
    END;

    COMMIT TRANSACTION;
END TRY
BEGIN CATCH
    IF @@TRANCOUNT > 0 ROLLBACK TRANSACTION;
    THROW;
END CATCH;
GO

PRINT N'DBX demo data initialized';
GO
