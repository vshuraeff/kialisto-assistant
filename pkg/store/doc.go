// package store manages the plugin's data in memory, PostgreSQL or MySQL.
// transaction errors preserve foreign sentinels for errors.Is. for example,
// gorm.ErrRecordNotFound has the public message "storage is unavailable".
package store
